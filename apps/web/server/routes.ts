import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { z } from "zod";
import {
  KNOWLEDGE_KINDS,
  KNOWLEDGE_LAYERS,
  KNOWLEDGE_STATUSES,
  KNOWLEDGE_TYPES,
  RISK_LEVELS,
  SIGNAL_KINDS,
  SIGNAL_SCOPES,
  SIGNAL_STATUSES,
  WORK_KINDS,
  WORK_PRIORITIES,
  WORK_STATUSES,
  type Actor,
  type KnowledgeEntry,
  type KnowledgeKind,
  type KnowledgeLayer,
  type ProjectContext,
  type WorkStatus,
} from "../../../src/domain/index.ts";
import { withImmediateTransaction } from "../../../src/db/transaction.ts";
import {
  discardMaterialized,
  findProjectSkillLocations,
  invalidKnowledgeInput,
  materializeKnowledge,
  requireProjectSkillLocation,
  resolveUserHome,
  retireKnowledgeArtifact,
  runKnowledgeWriteChecks,
  throwIfChecksFailed,
  type MaterializeResult,
} from "../../../src/knowledge/materialize/index.ts";
import { syncKnowledgeLanding } from "../../../src/knowledge/materialize/sync.ts";
import {
  createKnowledgeEntry,
  getKnowledgeEntry,
  getKnowledgeUsageStats,
  readKnowledgeEntry,
  setKnowledgeEntryStatus,
  updateKnowledgeEntry,
} from "../../../src/knowledge/store.ts";
import {
  diffKnowledgeVersions,
  listKnowledgeVersions,
  readKnowledgeSnapshot,
  requireKnowledgeVersion,
  restoreKnowledgeVersion,
  rowToKnowledgeEntry,
  type KnowledgeEntryRow,
} from "../../../src/knowledge/versions.ts";
import { getProject, listProjects } from "../../../src/project/registry.ts";
import { ERROR_CODES, SmileworkError } from "../../../src/shared/errors.ts";
import {
  canonicalizePath,
  smileworkHome,
  smileworkKnowledgeStorePath,
} from "../../../src/shared/paths.ts";
import { createSignal, listSignals, markSignals } from "../../../src/signal/store.ts";
import { inspectStatus } from "../../../src/status/inspect.ts";
import {
  computeScores,
  type ScoreRole,
} from "../../../src/telemetry/index.ts";
import { readTranscriptSession } from "../../../src/transcripts/read.ts";
import { searchTranscripts } from "../../../src/transcripts/search.ts";
import { TRANSCRIPT_SOURCES } from "../../../src/transcripts/types.ts";
import {
  createWork,
  getWorkDetail,
  listWorks,
  type ListWorksInput,
  type ListWorksResult,
  updateWork,
} from "../../../src/work/crud.ts";
import { completeWork, reviewWork } from "../../../src/work/lifecycle.ts";
import { buildLiveAgents, projectDisplayName } from "./agents.ts";
import { errorResponse, failureResponse, jsonResponse } from "./errors.ts";
import { mapEventRow, type EventFeedItem, type RealtimeHub } from "./watcher.ts";

export interface ApiDependencies {
  db: () => Database;
  env: NodeJS.ProcessEnv;
  realtime: RealtimeHub;
  now: () => number;
}

const MAX_EVIDENCE_OUTPUT_BYTES = 512 * 1024;

const createWorkSchema = z.object({
  kind: z.enum(WORK_KINDS).default("task"),
  title: z.string().trim().min(1).max(200),
  objective: z.string().max(4000).optional(),
  nonGoals: z.array(z.string().min(1).max(500)).max(50).default([]),
  contextRefs: z.array(z.string().min(1).max(500)).max(100).default([]),
  scopePaths: z.array(z.string().min(1).max(500)).max(100).default([]),
  acceptance: z.array(z.string().min(1).max(500)).max(50).default([]),
  dependsOn: z.array(z.string().min(1).max(200)).max(100).default([]),
  parentId: z.string().min(1).max(200).optional(),
  priority: z.enum(WORK_PRIORITIES).default("normal"),
  risk: z.enum(RISK_LEVELS).default("medium"),
  labels: z.array(z.string().min(1).max(64)).max(20).default([]),
  owner: z.string().trim().min(1).max(100).optional(),
});

const evidenceInputSchema = z.object({
  kind: z.enum(["verify_run", "link", "output", "note", "handoff", "ruling"]),
  summary: z.string().trim().min(1).max(500),
  command: z.string().min(1).max(4000).optional(),
  output: z.string().max(20000).optional(),
  url: z.string().url().max(2000).optional(),
  path: z.string().min(1).max(1000).optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});

const updateWorkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  objective: z.string().max(4000).nullable().optional(),
  nonGoals: z.array(z.string().min(1).max(500)).max(50).optional(),
  contextRefs: z.array(z.string().min(1).max(500)).max(100).optional(),
  scopePaths: z.array(z.string().min(1).max(500)).max(100).optional(),
  acceptance: z.array(z.string().min(1).max(500)).max(50).optional(),
  status: z.enum(WORK_STATUSES).optional(),
  owner: z.string().trim().min(1).max(100).optional(),
  priority: z.enum(WORK_PRIORITIES).optional(),
  risk: z.enum(RISK_LEVELS).nullable().optional(),
  labels: z.array(z.string().min(1).max(64)).max(20).optional(),
  parentId: z.string().min(1).max(200).nullable().optional(),
  addDependsOn: z.array(z.string().min(1).max(200)).max(100).optional(),
  removeDependsOn: z.array(z.string().min(1).max(200)).max(100).optional(),
  evidence: z.array(evidenceInputSchema).max(50).optional(),
  takeover: z.boolean().optional(),
});

const reviewWorkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  verdict: z.enum(["approve", "concerns", "reject"]),
  note: z.string().max(4000).optional(),
  reviewer: z.string().trim().min(1).max(200).optional(),
});

const completeWorkSchema = z.object({
  expectedVersion: z.number().int().min(1),
  acceptance: z.array(
    z.object({
      criterion: z.string().min(1).max(500),
      met: z.boolean(),
      evidenceIds: z.array(z.string().min(1)).default([]),
    }),
  ),
  note: z.string().max(4000).optional(),
});

const createKnowledgeSchema = z.object({
  knowledgeId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(
      /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
      "knowledgeId 只能包含英文字母、數字、句點、底線與連字號，且必須以英文字母或數字開頭。",
    ),
  layer: z.enum(KNOWLEDGE_LAYERS).default("project"),
  projectId: z.string().min(1).nullable().optional(),
  kind: z.enum(KNOWLEDGE_KINDS).default("memory"),
  type: z.enum(KNOWLEDGE_TYPES).default("decision"),
  title: z.string().trim().min(1).max(500),
  description: z.string().max(1024).default(""),
  pinned: z.boolean().default(false),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
  scopePaths: z.array(z.string().trim().min(1).max(500)).max(100).default([]),
  content: z.string().min(1),
  reason: z.string().max(2000).optional(),
});

const updateKnowledgeSchema = z.object({
  expectedVersion: z.number().int().min(1).optional(),
  title: z.string().trim().min(1).max(500).optional(),
  description: z.string().max(1024).optional(),
  pinned: z.boolean().optional(),
  tags: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
  scopePaths: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
  content: z.string().min(1),
  reason: z.string().max(2000).optional(),
});

const setKnowledgeStatusSchema = z.object({
  status: z.enum(KNOWLEDGE_STATUSES),
  expectedVersion: z.number().int().min(1).optional(),
});

const revertKnowledgeSchema = z.object({
  version: z.number().int().min(1),
  expectedVersion: z.number().int().min(1).optional(),
  reason: z.string().max(1000).optional(),
});

const createSignalSchema = z.object({
  projectId: z.string().min(1).nullable().optional(),
  scope: z.enum(SIGNAL_SCOPES).default("project"),
  kind: z.enum(SIGNAL_KINDS),
  content: z.string().trim().min(1).max(1000),
  workId: z.string().min(1).nullable().optional(),
  refs: z.array(z.string().trim().min(1).max(500)).max(50).default([]),
});

const markSignalsSchema = z.object({
  ids: z.array(z.string().min(1)).min(1).max(100),
  status: z.enum(SIGNAL_STATUSES),
  reason: z.string().max(1000).optional(),
  resultRefs: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
});

/** 訊號列表的 scope：all 是合併視角，project／global 對應實際儲存層。 */
const SIGNAL_LIST_SCOPES = ["all", ...SIGNAL_SCOPES] as const;
type SignalListScope = (typeof SIGNAL_LIST_SCOPES)[number];

function resolveRequestActor(req: Request, env: NodeJS.ProcessEnv): Actor {
  const headerName = req.headers.get("x-smilework-actor")?.trim();
  const headerModel = req.headers.get("x-smilework-model")?.trim();
  const safeName =
    headerName && /^[A-Za-z0-9._-]{1,64}$/.test(headerName)
      ? headerName
      : env.SMILEWORK_UI_ACTOR?.trim() || "human";
  const safeModel =
    headerModel && headerModel.length <= 100 ? headerModel : "web-ui";
  return { name: safeName, model: safeModel, declared: true };
}

async function parseJsonBody(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new SmileworkError(
      ERROR_CODES.invalidInput,
      "請求內文不是合法的 JSON。",
      "請確認送出的 JSON 格式正確。",
    );
  }
}

function projectContextFor(db: Database, projectId: string): ProjectContext {
  const project = getProject(db, projectId);
  if (!project) {
    throw new SmileworkError(
      ERROR_CODES.projectNotFound,
      `找不到專案：${projectId}`,
      "請從專案清單選擇一個已登記的專案。",
      { projectId },
    );
  }
  return {
    projectId: project.projectId,
    rootPath: project.rootPath,
    worktreePath: project.rootPath,
    commonDir: project.commonDir,
  };
}

function parseEntryId(raw: string): number {
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new SmileworkError(
      ERROR_CODES.invalidInput,
      `知識 entryId 不正確：${raw}`,
      "請提供正整數 entryId。",
      { entryId: raw },
    );
  }
  return parsed;
}

function parseIntParam(value: string | null, fallback: number, min: number, max: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

const RELATIVE_SINCE = /^(\d+)([dhm])$/;
const SINCE_UNIT_MS: Readonly<Record<string, number>> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
};

/**
 * API 邊界把 `7d`／`24h`／`30m` 換成 `deps.now()` 起算的 ISO 時間，
 * 評分引擎本身只接受 ISO，與 CLI 的分工保持一致。
 */
function parseScoreSince(raw: string | null, nowMs: number): string | null {
  if (raw === null) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const relative = RELATIVE_SINCE.exec(trimmed);
  if (relative !== null) {
    const amount = Number(relative[1]);
    if (amount <= 0) {
      throw new SmileworkError(
        ERROR_CODES.validation,
        `since 的時間量必須大於 0：${raw}`,
        "請改用 7d、24h 或 30m 這種相對時間，或直接帶 ISO 時間。",
        { since: raw },
      );
    }
    const unit = relative[2] as string;
    return new Date(nowMs - amount * (SINCE_UNIT_MS[unit] as number)).toISOString();
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    throw new SmileworkError(
      ERROR_CODES.validation,
      `since 不是可解析的時間：${raw}`,
      "請改用 ISO 時間（例如 2026-12-01T00:00:00.000Z）或 7d／24h／30m。",
      { since: raw },
    );
  }
  return new Date(timestamp).toISOString();
}

function parseScoreRole(raw: string | null): ScoreRole {
  const value = raw?.trim() ?? "";
  if (value === "") {
    throw new SmileworkError(
      ERROR_CODES.validation,
      "缺少 role 參數。",
      "請指定 role=worker 或 role=orchestrator。",
    );
  }
  if (value !== "worker" && value !== "orchestrator") {
    throw new SmileworkError(
      ERROR_CODES.validation,
      `role 只能是 worker 或 orchestrator：${raw}`,
      "請指定 role=worker 或 role=orchestrator。",
      { role: raw },
    );
  }
  return value;
}

function parseScoreGroupBy(raw: string | null): readonly string[] | null {
  if (raw === null) return null;
  const fields = raw
    .split(",")
    .map((field) => field.trim())
    .filter((field) => field !== "");
  return fields.length === 0 ? null : fields;
}

/** 同時接受 `comparePrefix=a,b` 與重複參數 `comparePrefix=a&comparePrefix=b`。 */
function parseComparePrefix(url: URL): readonly [string, string] | null {
  const raw = url.searchParams.getAll("comparePrefix");
  if (raw.length === 0) return null;
  const values = raw
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
  if (values.length !== 2) {
    throw new SmileworkError(
      ERROR_CODES.validation,
      "comparePrefix 必須剛好兩個非空的 promptPrefixHash。",
      "用法：comparePrefix=<hashA>,<hashB> 或 comparePrefix=<hashA>&comparePrefix=<hashB>。",
      { comparePrefix: raw },
    );
  }
  return [values[0]!, values[1]!];
}

interface TelemetryRunRow {
  run_id: string;
  session_id: string;
  project_id: string | null;
  work_id: string | null;
  project_root: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  harness: string;
  harness_version: string | null;
  model: string;
  profile: string | null;
  prompt_prefix_hash: string | null;
  started_at: string;
  ended_at: string;
  duration_ms: number;
  stop_reason: string;
  steps: number;
  max_steps: number;
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  prefix_drift_count: number;
  broker_cache_hits: number;
  broker_cache_misses: number;
  codemode_search_calls: number;
  codemode_exec_calls: number;
  codemode_host_calls: number;
  preflight_rejects: number;
  sandbox_oom_kills: number;
  sandbox_timeouts: number;
  output_spill_count: number;
  policy_denies: number;
  loop_breaker_trips: number;
  compaction_count: number;
  exec_queue_wait_ms: number;
  ram_throttle_ms: number;
  raw_json: string | null;
  ingested_at: string;
  completed_commit: string | null;
  work_title: string | null;
  work_status: string | null;
}

/** `run_telemetry` 一列的 API 表示；欄位一律 camelCase，成本另外算好。 */
export interface TelemetryRunSummary {
  runId: string;
  sessionId: string;
  projectId: string | null;
  workId: string | null;
  projectRoot: string | null;
  worktreePath: string | null;
  branchName: string | null;
  harness: string;
  harnessVersion: string | null;
  model: string;
  profile: string | null;
  promptPrefixHash: string | null;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  stopReason: string;
  steps: number;
  maxSteps: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  uncachedInputTokens: number;
  prefixDriftCount: number;
  brokerCacheHits: number;
  brokerCacheMisses: number;
  codemodeSearchCalls: number;
  codemodeExecCalls: number;
  codemodeHostCalls: number;
  preflightRejects: number;
  sandboxOomKills: number;
  sandboxTimeouts: number;
  outputSpillCount: number;
  policyDenies: number;
  loopBreakerTrips: number;
  compactionCount: number;
  execQueueWaitMs: number;
  ramThrottleMs: number;
  rawJson: string | null;
  ingestedAt: string;
  completedCommit: string | null;
  workTitle: string | null;
  workStatus: string | null;
}

function mapTelemetryRunRow(row: TelemetryRunRow): TelemetryRunSummary {
  return {
    runId: row.run_id,
    sessionId: row.session_id,
    projectId: row.project_id,
    workId: row.work_id,
    projectRoot: row.project_root,
    worktreePath: row.worktree_path,
    branchName: row.branch_name,
    harness: row.harness,
    harnessVersion: row.harness_version,
    model: row.model,
    profile: row.profile,
    promptPrefixHash: row.prompt_prefix_hash,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    stopReason: row.stop_reason,
    steps: row.steps,
    maxSteps: row.max_steps,
    inputTokens: row.input_tokens,
    cacheReadTokens: row.cache_read_tokens,
    cacheWriteTokens: row.cache_write_tokens,
    outputTokens: row.output_tokens,
    // 未命中快取的輸入 token 才是真實成本，快取讀取不算。
    uncachedInputTokens: Math.max(row.input_tokens - row.cache_read_tokens, 0),
    prefixDriftCount: row.prefix_drift_count,
    brokerCacheHits: row.broker_cache_hits,
    brokerCacheMisses: row.broker_cache_misses,
    codemodeSearchCalls: row.codemode_search_calls,
    codemodeExecCalls: row.codemode_exec_calls,
    codemodeHostCalls: row.codemode_host_calls,
    preflightRejects: row.preflight_rejects,
    sandboxOomKills: row.sandbox_oom_kills,
    sandboxTimeouts: row.sandbox_timeouts,
    outputSpillCount: row.output_spill_count,
    policyDenies: row.policy_denies,
    loopBreakerTrips: row.loop_breaker_trips,
    compactionCount: row.compaction_count,
    execQueueWaitMs: row.exec_queue_wait_ms,
    ramThrottleMs: row.ram_throttle_ms,
    rawJson: row.raw_json,
    ingestedAt: row.ingested_at,
    completedCommit: row.completed_commit,
    workTitle: row.work_title,
    workStatus: row.work_status,
  };
}

function readTelemetryRuns(
  db: Database,
  options: { workId?: string; projectId?: string; limit: number },
): { runs: TelemetryRunSummary[]; completedCommit: string | null } {
  const clauses: string[] = [];
  const params: Array<string | number> = [];

  if (options.workId) {
    clauses.push("r.work_id = ?");
    params.push(options.workId);
  }
  if (options.projectId) {
    clauses.push("r.project_id = ?");
    params.push(options.projectId);
  }
  params.push(options.limit);

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .query<TelemetryRunRow, Array<string | number>>(
      `SELECT r.run_id, r.session_id, r.project_id, r.work_id, r.project_root, r.worktree_path,
              r.branch_name, r.harness, r.harness_version, r.model, r.profile, r.prompt_prefix_hash,
              r.started_at, r.ended_at, r.duration_ms, r.stop_reason, r.steps, r.max_steps,
              r.input_tokens, r.cache_read_tokens, r.cache_write_tokens, r.output_tokens,
              r.prefix_drift_count, r.broker_cache_hits, r.broker_cache_misses,
              r.codemode_search_calls, r.codemode_exec_calls, r.codemode_host_calls,
              r.preflight_rejects, r.sandbox_oom_kills, r.sandbox_timeouts, r.output_spill_count,
              r.policy_denies, r.loop_breaker_trips, r.compaction_count, r.exec_queue_wait_ms,
              r.ram_throttle_ms, r.raw_json, r.ingested_at,
              w.completed_commit AS completed_commit, w.title AS work_title, w.status AS work_status
       FROM run_telemetry AS r
       LEFT JOIN work_items AS w ON w.work_id = r.work_id
       ${where}
       ORDER BY r.ended_at DESC, r.ingested_at DESC
       LIMIT ?`,
    )
    .all(...params);

  // 沒有 run 但工作已結案時，仍要能顯示結案 commit。
  let completedCommit: string | null = null;
  if (options.workId) {
    const work = db
      .query<{ completed_commit: string | null }, [string]>(
        "SELECT completed_commit FROM work_items WHERE work_id = ?",
      )
      .get(options.workId);
    completedCommit = work?.completed_commit ?? null;
  }

  return { runs: rows.map(mapTelemetryRunRow), completedCommit };
}

function readProjectEvents(
  db: Database,
  projectId: string,
  options: { afterSequence?: number; limit: number; workId?: string; actor?: string },
): { events: EventFeedItem[]; latestSequence: number } {
  const clauses = ["project_id = ?"];
  const params: Array<string | number> = [projectId];

  if (options.afterSequence !== undefined) {
    clauses.push("sequence > ?");
    params.push(options.afterSequence);
  }
  if (options.workId) {
    clauses.push("work_id = ?");
    params.push(options.workId);
  }
  if (options.actor) {
    clauses.push("actor = ?");
    params.push(options.actor);
  }

  const order = options.afterSequence !== undefined ? "ASC" : "DESC";
  params.push(options.limit);

  const rows = db
    .query<
      {
        event_id: string;
        project_id: string;
        sequence: number;
        kind: string;
        actor: string;
        actor_model: string | null;
        work_id: string | null;
        from_status: string | null;
        to_status: string | null;
        resolution: string | null;
        summary: string | null;
        details: string | null;
        created_at: string;
      },
      Array<string | number>
    >(
      `SELECT event_id, project_id, sequence, kind, actor, actor_model, work_id,
              from_status, to_status, resolution, summary, details, created_at
       FROM events
       WHERE ${clauses.join(" AND ")}
       ORDER BY sequence ${order}
       LIMIT ?`,
    )
    .all(...params);

  const maxRow = db
    .query<{ max_seq: number | null }, [string]>(
      "SELECT MAX(sequence) AS max_seq FROM events WHERE project_id = ?",
    )
    .get(projectId);

  const mapped = rows.map(mapEventRow);
  return {
    events: order === "DESC" ? mapped : mapped.reverse(),
    latestSequence: maxRow?.max_seq ?? 0,
  };
}

function listProjectsWithStats(db: Database) {
  const projects = listProjects(db);
  const countRows = db
    .query<{ project_id: string; status: string; cnt: number }, []>(
      "SELECT project_id, status, COUNT(*) AS cnt FROM work_items GROUP BY project_id, status",
    )
    .all();
  const latestEventRows = db
    .query<{ project_id: string; last_event_at: string; max_seq: number }, []>(
      "SELECT project_id, MAX(created_at) AS last_event_at, MAX(sequence) AS max_seq FROM events GROUP BY project_id",
    )
    .all();

  const countsByProject = new Map<string, Record<string, number>>();
  for (const row of countRows) {
    const bucket = countsByProject.get(row.project_id) ?? {
      open: 0,
      in_progress: 0,
      blocked: 0,
      review: 0,
      done: 0,
      cancelled: 0,
    };
    bucket[row.status] = row.cnt;
    countsByProject.set(row.project_id, bucket);
  }

  const eventsByProject = new Map<string, { lastEventAt: string; latestSequence: number }>();
  for (const row of latestEventRows) {
    eventsByProject.set(row.project_id, {
      lastEventAt: row.last_event_at,
      latestSequence: row.max_seq,
    });
  }

  return projects.map((project) => {
    const counts = countsByProject.get(project.projectId) ?? {
      open: 0,
      in_progress: 0,
      blocked: 0,
      review: 0,
      done: 0,
      cancelled: 0,
    };
    const eventMeta = eventsByProject.get(project.projectId);
    const activeCount =
      (counts.open ?? 0) +
      (counts.in_progress ?? 0) +
      (counts.blocked ?? 0) +
      (counts.review ?? 0);
    return {
      ...project,
      name: projectDisplayName(project.rootPath, project.projectId),
      counts,
      activeCount,
      lastEventAt: eventMeta?.lastEventAt ?? project.updatedAt,
      latestSequence: eventMeta?.latestSequence ?? 0,
    };
  });
}

type WorkListItem = ListWorksResult["items"][number];

/** 掃描用的頁面大小；只是為了攤平 listWorks 的 LIMIT，跟 API 回傳的 limit 無關。 */
const WORK_SCAN_PAGE_SIZE = 200;

function matchesWorkSearch(item: WorkListItem, search: string): boolean {
  const hay = [
    item.id,
    item.title,
    item.objective ?? "",
    item.owner,
    item.labels.join(" "),
    item.scopePaths.join(" "),
  ]
    .join("\n")
    .toLowerCase();
  return hay.includes(search);
}

/**
 * 先篩選再分頁：一旦先套 listWorks 的 LIMIT，不在前幾頁的符合項目就永遠找不到，
 * 回傳筆數與 total 都會失真（評分總覽用 search 反查工作所屬專案就是苦主）。
 */
function listWorksForApi(
  db: Database,
  projectId: string,
  filters: Omit<ListWorksInput, "limit" | "cursor">,
  options: { search: string; limit: number; cursor: string | undefined },
): { items: WorkListItem[]; nextCursor: string | null; total: number } {
  const matched: WorkListItem[] = [];
  let cursor = options.cursor;

  for (;;) {
    const page = listWorks(db, projectId, {
      ...filters,
      limit: WORK_SCAN_PAGE_SIZE,
      cursor,
    });
    matched.push(
      ...page.items.filter(
        (item) => options.search === "" || matchesWorkSearch(item, options.search),
      ),
    );
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }

  const items = matched.slice(0, options.limit);
  const lastItem = items[items.length - 1];
  return {
    items,
    nextCursor: lastItem !== undefined && matched.length > items.length ? lastItem.id : null,
    total: matched.length,
  };
}

function listKnowledgeForApi(
  db: Database,
  env: NodeJS.ProcessEnv,
  url: URL,
) {
  const scope = (url.searchParams.get("scope") ?? "all") as "all" | "project" | "global";
  const projectId = url.searchParams.get("projectId")?.trim() || null;
  const kind = url.searchParams.get("kind")?.trim() || null;
  const status = (url.searchParams.get("status") ?? "active") as "active" | "retired" | "all";
  const query = (url.searchParams.get("query") ?? "").trim().toLowerCase();
  const limit = parseIntParam(url.searchParams.get("limit"), 100, 1, 200);

  const clauses: string[] = [];
  const params: Array<string> = [];

  if (scope === "global") {
    clauses.push("layer = 'global'");
  } else if (scope === "project") {
    if (!projectId) {
      throw new SmileworkError(
        ERROR_CODES.invalidInput,
        "scope=project 時必須指定 projectId。",
        "請提供 projectId 或改用 scope=all。",
      );
    }
    clauses.push("layer = 'project' AND project_id = ?");
    params.push(projectId);
  } else if (projectId) {
    clauses.push("(layer = 'global' OR (layer = 'project' AND project_id = ?))");
    params.push(projectId);
  }

  if (kind && (KNOWLEDGE_KINDS as readonly string[]).includes(kind)) {
    clauses.push("kind = ?");
    params.push(kind);
  }

  if (status !== "all" && (KNOWLEDGE_STATUSES as readonly string[]).includes(status)) {
    clauses.push("status = ?");
    params.push(status);
  }

  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const rows = db
    .query<KnowledgeEntryRow, string[]>(
      `SELECT * FROM knowledge_entries ${where} ORDER BY pinned DESC, updated_at DESC, id DESC`,
    )
    .all(...params);

  const storeOptions = { storeRoot: smileworkKnowledgeStorePath(env) };
  const previewFor = (entry: ReturnType<typeof rowToKnowledgeEntry>): string => {
    try {
      const version = requireKnowledgeVersion(db, entry.id, entry.currentVersion);
      return readKnowledgeSnapshot(version.snapshotPath, version.sha256, storeOptions);
    } catch {
      return "";
    }
  };

  // 沒有搜尋條件時不必為每一列讀快照：SQL 已經排好序，裁切後就是分頁結果。
  if (!query) {
    return {
      items: rows.slice(0, limit).map((row) => {
        const entry = rowToKnowledgeEntry(row);
        return { ...entry, snippet: previewFor(entry).slice(0, 220) };
      }),
      total: rows.length,
    };
  }

  // 搜尋要先看過所有符合的項目才算得出真實 total，最後才裁切成 limit。
  const matched = [];
  for (const row of rows) {
    const entry = rowToKnowledgeEntry(row);
    const contentPreview = previewFor(entry);
    const haystack = [
      entry.knowledgeId,
      entry.title,
      entry.description,
      entry.type,
      entry.tags.join(" "),
      entry.scopePaths.join(" "),
      contentPreview,
    ]
      .join("\n")
      .toLowerCase();
    if (!haystack.includes(query)) continue;
    matched.push({ ...entry, snippet: contentPreview.slice(0, 220) });
  }

  return { items: matched.slice(0, limit), total: matched.length };
}

function readEvidenceOutputSafely(
  db: Database,
  env: NodeJS.ProcessEnv,
  projectId: string,
  workId: string,
  evidenceId: string,
) {
  const row = db
    .query<
      {
        evidence_id: string;
        output: string | null;
        output_path: string | null;
        command: string | null;
        exit_code: number | null;
        duration_ms: number | null;
        summary: string;
      },
      [string, string, string]
    >(
      `SELECT evidence_id, output, output_path, command, exit_code, duration_ms, summary
       FROM evidence
       WHERE project_id = ? AND work_id = ? AND evidence_id = ?`,
    )
    .get(projectId, workId, evidenceId);

  if (!row) {
    throw new SmileworkError(
      ERROR_CODES.notFound,
      `找不到證據：${evidenceId}`,
      "請重新載入工作詳情確認證據 ID。",
      { projectId, workId, evidenceId },
    );
  }

  if (row.output_path) {
    const evidenceRoot = canonicalizePath(join(smileworkHome(env), "evidence"));
    const targetPath = canonicalizePath(row.output_path);
    const allowed = targetPath === evidenceRoot || targetPath.startsWith(`${evidenceRoot}/`);
    if (!allowed) {
      throw new SmileworkError(
        ERROR_CODES.pathNotAllowed,
        "證據輸出路徑不在 SmileWork evidence 目錄內，已拒絕讀取。",
        "只允許讀取 ~/.smilework/evidence/ 內的驗證輸出檔。",
        { evidenceId },
      );
    }
    if (existsSync(targetPath)) {
      const stats = statSync(targetPath);
      const raw = readFileSync(targetPath);
      const truncated = raw.byteLength > MAX_EVIDENCE_OUTPUT_BYTES;
      const slice = truncated ? raw.subarray(raw.byteLength - MAX_EVIDENCE_OUTPUT_BYTES) : raw;
      return {
        evidenceId: row.evidence_id,
        summary: row.summary,
        command: row.command,
        exitCode: row.exit_code,
        durationMs: row.duration_ms,
        outputPath: targetPath,
        content: slice.toString("utf8"),
        truncated,
        totalBytes: stats.size,
      };
    }
  }

  const fallback = row.output ?? "";
  return {
    evidenceId: row.evidence_id,
    summary: row.summary,
    command: row.command,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    outputPath: row.output_path,
    content: fallback,
    truncated: false,
    totalBytes: Buffer.byteLength(fallback, "utf8"),
  };
}

// ── Studio 知識落地 ──────────────────────────────────────────────────
// Studio 的知識 CRUD 與 knowledge_write / knowledge_retire / knowledge_revert 共用同一條流程：
// 先跑內容檢查，再於單一交易內寫 DB 與宿主檔案。少了落地這一步，Studio 建立的技能不會產出
// SKILL.md，MCP 端的知識工具就全部失敗。

interface KnowledgeLandingTargets {
  readonly smileworkHome: string;
  readonly home: string;
}

/** 落地路徑一律由 server 的 env 推導，不讀全域 process.env。 */
function knowledgeLandingTargets(env: NodeJS.ProcessEnv): KnowledgeLandingTargets {
  const home = smileworkHome(env);
  return { smileworkHome: home, home: resolveUserHome(home) };
}

function memoryMetadataForLanding(entry: KnowledgeEntry) {
  return {
    title: entry.title,
    description: entry.description,
    type: entry.type,
    pinned: entry.pinned,
    source: entry.source,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    verifiedAt: entry.updatedAt,
  };
}

/** 與 knowledge_write 相同的內容檢查；錯誤碼由 errors.ts 轉成對應的 HTTP 狀態。 */
function assertKnowledgeWriteChecks(
  db: Database,
  input: {
    readonly kind: KnowledgeKind;
    readonly layer: KnowledgeLayer;
    readonly projectId: string | null;
    readonly knowledgeId: string;
    readonly title: string;
    readonly description: string;
    readonly tags: readonly string[];
    readonly reason: string | undefined;
    readonly content: string;
  },
): void {
  throwIfChecksFailed(
    runKnowledgeWriteChecks(
      {
        kind: input.kind,
        layer: input.layer,
        projectId: input.projectId,
        knowledgeId: input.knowledgeId,
        title: input.title,
        description: input.description,
        source: "manual",
        tags: input.tags,
        reason: input.reason,
        sourceSignalIds: [],
        content: input.content,
        files: [],
      },
      db,
    ),
  );
}

/**
 * 專案層知識的落地根目錄：Studio 沒有工作目錄，以已登記專案的主 checkout 為準；
 * 找不到專案時回 null，由落地流程自己 fail closed。
 */
function knowledgeProjectPath(db: Database, projectId: string | null): string | null {
  if (!projectId) return null;
  return getProject(db, projectId)?.rootPath ?? null;
}

/**
 * 專案技能的實體檔案可能只落在其他 worktree，以 requireProjectSkillLocation 的判斷為準。
 * allowMissing 讓舊資料（DB 有項目、宿主沒有檔案）在這次寫入時直接把檔案補回來。
 */
function skillProjectPath(
  db: Database,
  entry: Pick<KnowledgeEntry, "kind" | "layer" | "knowledgeId" | "projectId">,
  projectPath: string | null,
): string | null {
  if (entry.layer !== "project" || entry.kind !== "skill" || entry.projectId === null) {
    return projectPath;
  }
  const location = requireProjectSkillLocation(
    db,
    entry.projectId,
    entry.knowledgeId,
    projectPath ?? undefined,
    { allowMissing: true },
  );
  return location?.worktreePath ?? projectPath;
}

export async function handleApiRequest(req: Request, deps: ApiDependencies): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;
  const method = req.method.toUpperCase();

  try {
    if (method === "GET" && pathname === "/api/health") {
      return jsonResponse({
        ok: true,
        status: "healthy",
        clients: deps.realtime.clientCount,
        timestamp: new Date().toISOString(),
      });
    }

    if (method === "GET" && pathname === "/api/status") {
      const report = inspectStatus({ env: deps.env });
      return jsonResponse({
        ok: true,
        data: {
          ...report,
          realtimeClients: deps.realtime.clientCount,
          smileworkHome: smileworkHome(deps.env),
        },
      });
    }

    if (method === "GET" && pathname === "/api/projects") {
      const projects = listProjectsWithStats(deps.db());
      return jsonResponse({ ok: true, data: { projects } });
    }

    if (method === "GET" && pathname === "/api/agents/live") {
      return jsonResponse({ ok: true, data: buildLiveAgents(deps.db(), deps.now()) });
    }

    if (method === "GET" && pathname === "/api/scores") {
      const role = parseScoreRole(url.searchParams.get("role"));
      const projectId = url.searchParams.get("projectId")?.trim() || null;
      const since = parseScoreSince(url.searchParams.get("since"), deps.now());
      const groupBy = parseScoreGroupBy(url.searchParams.get("groupBy"));
      const comparePrefix = parseComparePrefix(url);
      const db = deps.db();
      if (projectId) projectContextFor(db, projectId);
      const report = computeScores(db, { role, projectId, since, groupBy, comparePrefix });
      return jsonResponse({ ok: true, data: report });
    }

    if (method === "GET" && pathname === "/api/telemetry/runs") {
      const workId = url.searchParams.get("workId")?.trim() || undefined;
      const projectId = url.searchParams.get("projectId")?.trim() || undefined;
      const limit = parseIntParam(url.searchParams.get("limit"), 50, 1, 200);
      const data = readTelemetryRuns(deps.db(), { workId, projectId, limit });
      return jsonResponse({ ok: true, data });
    }

    // /api/projects/:projectId/events
    const eventsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/events$/);
    if (eventsMatch && method === "GET") {
      const projectId = decodeURIComponent(eventsMatch[1]!);
      projectContextFor(deps.db(), projectId);
      const afterRaw = url.searchParams.get("afterSequence");
      const afterSequence = afterRaw !== null && afterRaw !== "" ? Number(afterRaw) : undefined;
      if (afterSequence !== undefined && (!Number.isInteger(afterSequence) || afterSequence < 0)) {
        throw new SmileworkError(
          ERROR_CODES.invalidInput,
          "afterSequence 必須是非負整數。",
          "請傳入 0 以上的整數。",
        );
      }
      const limit = parseIntParam(url.searchParams.get("limit"), 80, 1, 200);
      const workId = url.searchParams.get("workId")?.trim() || undefined;
      const actor = url.searchParams.get("actor")?.trim() || undefined;
      const data = readProjectEvents(deps.db(), projectId, {
        afterSequence,
        limit,
        workId,
        actor,
      });
      return jsonResponse({ ok: true, data });
    }

    // /api/projects/:projectId/works
    const worksMatch = pathname.match(/^\/api\/projects\/([^/]+)\/works$/);
    if (worksMatch) {
      const projectId = decodeURIComponent(worksMatch[1]!);
      const db = deps.db();
      const project = projectContextFor(db, projectId);

      if (method === "GET") {
        const statusParam = url.searchParams.get("status")?.trim();
        let statuses: WorkStatus[] | undefined;
        if (statusParam === "all") {
          statuses = [...WORK_STATUSES];
        } else if (statusParam) {
          const split = statusParam
            .split(",")
            .map((s) => s.trim())
            .filter((s): s is WorkStatus => (WORK_STATUSES as readonly string[]).includes(s));
          if (split.length > 0) statuses = split;
        }
        const owner = url.searchParams.get("owner")?.trim() || undefined;
        const kindParam = url.searchParams.get("kind")?.trim();
        const kind =
          kindParam && (WORK_KINDS as readonly string[]).includes(kindParam)
            ? (kindParam as (typeof WORK_KINDS)[number])
            : undefined;
        const label = url.searchParams.get("label")?.trim() || undefined;
        const parentId = url.searchParams.get("parentId")?.trim() || undefined;
        const cursor = url.searchParams.get("cursor")?.trim() || undefined;
        const limit = parseIntParam(url.searchParams.get("limit"), 100, 1, 200);
        const search = url.searchParams.get("search")?.trim().toLowerCase() ?? "";

        const result = listWorksForApi(
          db,
          projectId,
          { status: statuses, owner, kind, label, parentId },
          { search, limit, cursor },
        );

        return jsonResponse({ ok: true, data: result });
      }

      if (method === "POST") {
        const body = createWorkSchema.parse(await parseJsonBody(req));
        const actor = resolveRequestActor(req, deps.env);
        const result = createWork(db, project, actor, {
          ...body,
          owner: body.owner ?? actor.name,
        });
        if (!result.ok) return failureResponse(result);
        deps.realtime.notifyMutation(["work", "projects"], projectId);
        return jsonResponse(result, 201);
      }
    }

    // /api/projects/:projectId/works/:workId/evidence/:evidenceId/output
    const evidenceOutputMatch = pathname.match(
      /^\/api\/projects\/([^/]+)\/works\/([^/]+)\/evidence\/([^/]+)\/output$/,
    );
    if (evidenceOutputMatch && method === "GET") {
      const projectId = decodeURIComponent(evidenceOutputMatch[1]!);
      const workId = decodeURIComponent(evidenceOutputMatch[2]!);
      const evidenceId = decodeURIComponent(evidenceOutputMatch[3]!);
      const data = readEvidenceOutputSafely(deps.db(), deps.env, projectId, workId, evidenceId);
      return jsonResponse({ ok: true, data });
    }

    // /api/projects/:projectId/works/:workId/review
    const reviewMatch = pathname.match(/^\/api\/projects\/([^/]+)\/works\/([^/]+)\/review$/);
    if (reviewMatch && method === "POST") {
      const projectId = decodeURIComponent(reviewMatch[1]!);
      const workId = decodeURIComponent(reviewMatch[2]!);
      const db = deps.db();
      projectContextFor(db, projectId);
      const body = reviewWorkSchema.parse(await parseJsonBody(req));
      const actor = resolveRequestActor(req, deps.env);
      const result = reviewWork(db, projectId, actor, {
        id: workId,
        expectedVersion: body.expectedVersion,
        verdict: body.verdict,
        note: body.note,
        reviewer: body.reviewer,
      });
      if (!result.ok) return failureResponse(result);
      deps.realtime.notifyMutation(["work"], projectId);
      return jsonResponse(result);
    }

    // /api/projects/:projectId/works/:workId/complete
    const completeMatch = pathname.match(/^\/api\/projects\/([^/]+)\/works\/([^/]+)\/complete$/);
    if (completeMatch && method === "POST") {
      const projectId = decodeURIComponent(completeMatch[1]!);
      const workId = decodeURIComponent(completeMatch[2]!);
      const db = deps.db();
      const project = projectContextFor(db, projectId);
      const body = completeWorkSchema.parse(await parseJsonBody(req));
      const actor = resolveRequestActor(req, deps.env);
      const result = completeWork(
        db,
        projectId,
        actor,
        {
          id: workId,
          expectedVersion: body.expectedVersion,
          acceptance: body.acceptance,
          note: body.note,
        },
        { projectRoot: project.worktreePath },
      );
      if (!result.ok) return failureResponse(result);
      deps.realtime.notifyMutation(["work", "projects"], projectId);
      return jsonResponse(result);
    }

    // /api/projects/:projectId/works/:workId
    const workDetailMatch = pathname.match(/^\/api\/projects\/([^/]+)\/works\/([^/]+)$/);
    if (workDetailMatch) {
      const projectId = decodeURIComponent(workDetailMatch[1]!);
      const workId = decodeURIComponent(workDetailMatch[2]!);
      const db = deps.db();
      const project = projectContextFor(db, projectId);

      if (method === "GET") {
        const detail = getWorkDetail(db, projectId, workId);
        const { events } = readProjectEvents(db, projectId, { workId, limit: 60 });
        return jsonResponse({
          ok: true,
          data: {
            ...detail,
            events,
          },
        });
      }

      if (method === "PATCH") {
        const body = updateWorkSchema.parse(await parseJsonBody(req));
        const actor = resolveRequestActor(req, deps.env);
        const result = updateWork(db, project, actor, {
          id: workId,
          ...body,
        });
        if (!result.ok) return failureResponse(result);
        deps.realtime.notifyMutation(["work", "projects"], projectId);
        return jsonResponse(result);
      }
    }

    // /api/knowledge
    if (pathname === "/api/knowledge") {
      const db = deps.db();
      const storeOptions = { storeRoot: smileworkKnowledgeStorePath(deps.env) };

      if (method === "GET") {
        const data = listKnowledgeForApi(db, deps.env, url);
        return jsonResponse({ ok: true, data });
      }

      if (method === "POST") {
        const body = createKnowledgeSchema.parse(await parseJsonBody(req));
        const actor = resolveRequestActor(req, deps.env);
        if (body.layer === "project" && !body.projectId) {
          throw new SmileworkError(
            ERROR_CODES.invalidInput,
            "project 層的知識項目必須指定 projectId。",
            "提供已登記的專案 ID，或改用 global 層。",
            { field: "projectId" },
          );
        }
        if (body.layer === "global" && body.projectId) {
          throw new SmileworkError(
            ERROR_CODES.invalidInput,
            "global 層的知識項目不能指定 projectId。",
            "移除 projectId，或把 layer 改成 project。",
            { field: "projectId" },
          );
        }

        const projectId = body.layer === "project" ? (body.projectId ?? null) : null;
        const project = projectId === null ? null : projectContextFor(db, projectId);
        const projectPath = project?.worktreePath ?? null;
        const reason = body.reason ?? "從 SmileWork Studio 建立";
        const targets = knowledgeLandingTargets(deps.env);

        assertKnowledgeWriteChecks(db, {
          kind: body.kind,
          layer: body.layer,
          projectId,
          knowledgeId: body.knowledgeId,
          title: body.title,
          description: body.description,
          tags: body.tags,
          reason,
          content: body.content,
        });

        // 交易 rollback 只還原 DB；落地檔要自己記下來，出錯時用 discardMaterialized 收乾淨。
        const materializedRef: { current: MaterializeResult | null } = { current: null };
        try {
          const entry = withImmediateTransaction(db, () => {
            const created = createKnowledgeEntry(
              db,
              {
                knowledgeId: body.knowledgeId,
                layer: body.layer,
                projectId,
                kind: body.kind,
                type: body.type,
                title: body.title,
                description: body.description,
                pinned: body.pinned,
                tags: body.tags,
                scopePaths: body.scopePaths,
                content: body.content,
                actor: actor.name,
                actorModel: actor.model,
                reason,
              },
              storeOptions,
            );

            // 專案技能不能在其他 worktree 再落地第二份，判斷與 knowledge_write 一致。
            if (created.layer === "project" && created.kind === "skill" && projectId !== null) {
              const existingLocations = findProjectSkillLocations(
                db,
                projectId,
                created.knowledgeId,
                projectPath ?? undefined,
              );
              if (existingLocations.length > 0) {
                throw invalidKnowledgeInput(
                  `專案技能 ${created.knowledgeId} 已經存在於其他 worktree，不能再建立第二份。`,
                  "先確認哪個 worktree 的既有技能是正確來源；移除重複資料夾，或改用更新既有項目的方式。",
                  {
                    field: "files",
                    path: existingLocations[0]?.artifactPath,
                    knowledgeId: created.knowledgeId,
                    projectId,
                    worktrees: existingLocations.map((location) => location.worktreePath),
                  },
                );
              }
            }

            materializedRef.current = materializeKnowledge({
              kind: created.kind,
              layer: created.layer,
              projectId: created.projectId,
              knowledgeId: created.knowledgeId,
              content: body.content,
              files: [],
              home: targets.home,
              smileworkHome: targets.smileworkHome,
              projectPath,
              ...(created.kind === "memory"
                ? { memory: memoryMetadataForLanding(created) }
                : {}),
              mode: "create",
              preflightTargets: true,
            });
            return created;
          });

          deps.realtime.notifyMutation(["knowledge"], entry.projectId);
          return jsonResponse({ ok: true, summary: "知識已建立。", data: { entry } }, 201);
        } catch (error) {
          if (materializedRef.current) discardMaterialized(materializedRef.current);
          throw error;
        }
      }
    }

    // /api/knowledge/:entryId/diff
    const knowledgeDiffMatch = pathname.match(/^\/api\/knowledge\/([^/]+)\/diff$/);
    if (knowledgeDiffMatch && method === "GET") {
      const entryId = parseEntryId(knowledgeDiffMatch[1]!);
      const db = deps.db();
      const entry = getKnowledgeEntry(db, entryId);
      if (!entry) {
        throw new SmileworkError(ERROR_CODES.notFound, `找不到知識項目：${entryId}`, "請重新整理知識清單。");
      }
      const version = parseIntParam(url.searchParams.get("version"), entry.currentVersion, 1, 999999);
      const storeOptions = { storeRoot: smileworkKnowledgeStorePath(deps.env) };
      const diff = diffKnowledgeVersions(db, entryId, version, storeOptions);
      return jsonResponse({ ok: true, data: diff });
    }

    // /api/knowledge/:entryId/status
    const knowledgeStatusMatch = pathname.match(/^\/api\/knowledge\/([^/]+)\/status$/);
    if (knowledgeStatusMatch && method === "POST") {
      const entryId = parseEntryId(knowledgeStatusMatch[1]!);
      const body = setKnowledgeStatusSchema.parse(await parseJsonBody(req));
      const actor = resolveRequestActor(req, deps.env);
      const db = deps.db();
      const storeOptions = { storeRoot: smileworkKnowledgeStorePath(deps.env) };
      const targets = knowledgeLandingTargets(deps.env);

      const materializedRef: { current: MaterializeResult | null } = { current: null };
      try {
        const entry = withImmediateTransaction(db, () => {
          const updated = setKnowledgeEntryStatus(db, entryId, {
            status: body.status,
            expectedVersion: body.expectedVersion,
            actor: actor.name,
            actorModel: actor.model,
          });

          // 退役要把實體檔案移到封存區，重新啟用則要把檔案補回來，兩者都與 MCP 知識工具一致。
          if (updated.kind === "memory" || updated.kind === "skill") {
            const projectPath = skillProjectPath(
              db,
              updated,
              knowledgeProjectPath(db, updated.projectId),
            );
            if (updated.status === "retired") {
              retireKnowledgeArtifact({
                entry: updated,
                home: targets.home,
                smileworkHome: targets.smileworkHome,
                projectPath,
              });
            } else {
              const restored = readKnowledgeEntry(db, entryId, {
                ...storeOptions,
                recordUsage: false,
              });
              materializedRef.current = syncKnowledgeLanding({
                entry: updated,
                content: restored.content,
                home: targets.home,
                smileworkHome: targets.smileworkHome,
                projectPath,
              });
            }
          }
          return updated;
        });

        deps.realtime.notifyMutation(["knowledge"], entry.projectId);
        return jsonResponse({ ok: true, summary: "知識狀態已更新。", data: { entry } });
      } catch (error) {
        if (materializedRef.current) discardMaterialized(materializedRef.current);
        throw error;
      }
    }

    // /api/knowledge/:entryId/revert
    const knowledgeRevertMatch = pathname.match(/^\/api\/knowledge\/([^/]+)\/revert$/);
    if (knowledgeRevertMatch && method === "POST") {
      const entryId = parseEntryId(knowledgeRevertMatch[1]!);
      const body = revertKnowledgeSchema.parse(await parseJsonBody(req));
      const actor = resolveRequestActor(req, deps.env);
      const db = deps.db();
      const storeOptions = { storeRoot: smileworkKnowledgeStorePath(deps.env) };
      const targets = knowledgeLandingTargets(deps.env);

      const materializedRef: { current: MaterializeResult | null } = { current: null };
      try {
        const result = withImmediateTransaction(db, () => {
          const restored = restoreKnowledgeVersion(
            db,
            {
              entryId,
              version: body.version,
              expectedVersion: body.expectedVersion,
              actor: actor.name,
              actorModel: actor.model,
              reason: body.reason,
            },
            storeOptions,
          );

          // 還原只建立新版本；落地檔必須一起覆寫，否則宿主仍載入還原前的技能內容。
          // 退役項目沒有落地檔，不重新建立。
          if (
            restored.entry.status === "active" &&
            (restored.entry.kind === "memory" || restored.entry.kind === "skill")
          ) {
            const current = readKnowledgeEntry(db, entryId, {
              ...storeOptions,
              recordUsage: false,
            });
            materializedRef.current = syncKnowledgeLanding({
              entry: restored.entry,
              content: current.content,
              home: targets.home,
              smileworkHome: targets.smileworkHome,
              projectPath: skillProjectPath(
                db,
                restored.entry,
                knowledgeProjectPath(db, restored.entry.projectId),
              ),
            });
          }
          return restored;
        });

        deps.realtime.notifyMutation(["knowledge"], result.entry.projectId);
        return jsonResponse({ ok: true, summary: `已還原至版本 v${body.version}。`, data: result });
      } catch (error) {
        if (materializedRef.current) discardMaterialized(materializedRef.current);
        throw error;
      }
    }

    // /api/knowledge/:entryId
    const knowledgeDetailMatch = pathname.match(/^\/api\/knowledge\/([^/]+)$/);
    if (knowledgeDetailMatch) {
      const entryId = parseEntryId(knowledgeDetailMatch[1]!);
      const db = deps.db();
      const storeOptions = { storeRoot: smileworkKnowledgeStorePath(deps.env) };

      if (method === "GET") {
        const versionParam = url.searchParams.get("version");
        const version = versionParam ? parseEntryId(versionParam) : undefined;
        const contentResult = readKnowledgeEntry(db, entryId, {
          ...storeOptions,
          version,
          recordUsage: false,
        });
        const versions = listKnowledgeVersions(db, entryId);
        const usage = getKnowledgeUsageStats(db, entryId);
        return jsonResponse({
          ok: true,
          data: {
            ...contentResult,
            versions,
            usage,
          },
        });
      }

      if (method === "PATCH") {
        const body = updateKnowledgeSchema.parse(await parseJsonBody(req));
        const actor = resolveRequestActor(req, deps.env);
        const current = getKnowledgeEntry(db, entryId);
        if (!current) {
          throw new SmileworkError(
            ERROR_CODES.notFound,
            `找不到知識項目：${entryId}`,
            "請重新整理知識清單。",
          );
        }
        const reason = body.reason ?? "從 SmileWork Studio 更新";
        const targets = knowledgeLandingTargets(deps.env);

        assertKnowledgeWriteChecks(db, {
          kind: current.kind,
          layer: current.layer,
          projectId: current.projectId,
          knowledgeId: current.knowledgeId,
          title: body.title ?? current.title,
          description: body.description ?? current.description,
          tags: body.tags ?? current.tags,
          reason,
          content: body.content,
        });

        const materializedRef: { current: MaterializeResult | null } = { current: null };
        try {
          const entry = withImmediateTransaction(db, () => {
            const updated = updateKnowledgeEntry(
              db,
              entryId,
              {
                content: body.content,
                title: body.title,
                description: body.description,
                pinned: body.pinned,
                tags: body.tags,
                scopePaths: body.scopePaths,
                expectedVersion: body.expectedVersion,
                reason,
                actor: actor.name,
                actorModel: actor.model,
              },
              storeOptions,
            );

            materializedRef.current = syncKnowledgeLanding({
              entry: updated,
              content: body.content,
              home: targets.home,
              smileworkHome: targets.smileworkHome,
              projectPath: skillProjectPath(
                db,
                updated,
                knowledgeProjectPath(db, updated.projectId),
              ),
            });
            return updated;
          });

          deps.realtime.notifyMutation(["knowledge"], entry.projectId);
          return jsonResponse({ ok: true, summary: "知識已更新。", data: { entry } });
        } catch (error) {
          if (materializedRef.current) discardMaterialized(materializedRef.current);
          throw error;
        }
      }
    }

    // /api/signals
    if (pathname === "/api/signals") {
      const db = deps.db();
      if (method === "GET") {
        const scopeParam = url.searchParams.get("scope")?.trim() || "all";
        if (!(SIGNAL_LIST_SCOPES as readonly string[]).includes(scopeParam)) {
          throw new SmileworkError(
            ERROR_CODES.invalidInput,
            `scope 只能是 ${SIGNAL_LIST_SCOPES.join("、")}：${scopeParam}`,
            "請改用合法的 scope 再查詢訊號。",
          );
        }
        const scope = scopeParam as SignalListScope;
        const projectId = url.searchParams.get("projectId")?.trim() || null;
        // project／all 都要有已登記的專案，否則 listSignals 會丟內部錯誤變成 500。
        if (scope !== "global") {
          if (projectId === null) {
            throw new SmileworkError(
              ERROR_CODES.invalidInput,
              `scope=${scope} 時必須指定 projectId。`,
              "請提供 projectId，或改用 scope=global 查全域訊號。",
            );
          }
          projectContextFor(db, projectId);
        }
        const statusParam = url.searchParams.get("status")?.trim();
        const status =
          statusParam && (SIGNAL_STATUSES as readonly string[]).includes(statusParam)
            ? (statusParam as (typeof SIGNAL_STATUSES)[number])
            : undefined;
        const kindParam = url.searchParams.get("kind")?.trim();
        const kind =
          kindParam && (SIGNAL_KINDS as readonly string[]).includes(kindParam)
            ? (kindParam as (typeof SIGNAL_KINDS)[number])
            : undefined;
        const limit = parseIntParam(url.searchParams.get("limit"), 50, 1, 200);
        const offset = parseIntParam(url.searchParams.get("offset"), 0, 0, 10000);

        const result = listSignals(db, {
          projectId,
          scope,
          status,
          kind,
          limit,
          offset,
        });
        return jsonResponse({ ok: true, data: result });
      }

      if (method === "POST") {
        const body = createSignalSchema.parse(await parseJsonBody(req));
        const actor = resolveRequestActor(req, deps.env);
        // 專案層一定要帶已登記的專案，全域層一律不帶專案，避免訊號被寫錯層。
        if (body.scope === "project" && !body.projectId) {
          throw new SmileworkError(
            ERROR_CODES.invalidInput,
            "scope=project 時必須指定 projectId。",
            "請提供 projectId，或改用 scope=global 記錄全域訊號。",
          );
        }
        if (body.scope === "global" && body.projectId) {
          throw new SmileworkError(
            ERROR_CODES.invalidInput,
            "scope=global 時不能指定 projectId。",
            "全域訊號不屬於任何專案，請移除 projectId 或改用 scope=project。",
          );
        }
        const projectId = body.scope === "project" ? (body.projectId ?? null) : null;
        if (projectId !== null) {
          projectContextFor(db, projectId);
        }
        const result = createSignal(db, {
          projectId,
          scope: body.scope,
          kind: body.kind,
          content: body.content,
          workId: body.workId ?? null,
          refs: body.refs,
          idempotencyKey: null,
          actor,
        });
        deps.realtime.notifyMutation(["signals"], result.signal.projectId);
        return jsonResponse({ ok: true, summary: "訊號已記錄。", data: result }, 201);
      }
    }

    // /api/signals/mark
    if (pathname === "/api/signals/mark" && method === "POST") {
      const body = markSignalsSchema.parse(await parseJsonBody(req));
      const actor = resolveRequestActor(req, deps.env);
      const updated = markSignals(deps.db(), {
        ids: body.ids,
        status: body.status,
        reason: body.reason,
        resultRefs: body.resultRefs,
        actor,
      });
      deps.realtime.notifyMutation(["signals"]);
      return jsonResponse({ ok: true, summary: `已更新 ${updated.length} 筆訊號。`, data: { signals: updated } });
    }

    // /api/transcripts/search
    if (pathname === "/api/transcripts/search" && method === "GET") {
      const query = url.searchParams.get("query")?.trim() ?? "";
      const projectPath = url.searchParams.get("projectPath")?.trim() || undefined;
      const sourceParam = url.searchParams.get("source")?.trim();
      const source =
        sourceParam && (TRANSCRIPT_SOURCES as readonly string[]).includes(sourceParam)
          ? (sourceParam as (typeof TRANSCRIPT_SOURCES)[number])
          : undefined;
      const limit = parseIntParam(url.searchParams.get("limit"), 20, 1, 50);

      const result = searchTranscripts(
        {
          query,
          project: projectPath,
          source,
          limit,
        },
        {
          env: deps.env,
          autoIndex: false,
        },
      );
      if (!result.ok) return failureResponse(result);
      return jsonResponse(result);
    }

    // /api/transcripts/session
    if (pathname === "/api/transcripts/session" && method === "GET") {
      const sessionRef = url.searchParams.get("sessionRef")?.trim() ?? "";
      const fromTurn = parseIntParam(url.searchParams.get("fromTurn"), 1, 1, 999999);
      const maxTurns = parseIntParam(url.searchParams.get("maxTurns"), 15, 1, 50);
      const maxChars = parseIntParam(url.searchParams.get("maxChars"), 30000, 1000, 50000);
      const result = readTranscriptSession(
        {
          sessionRef,
          fromTurn,
          maxTurns,
          maxChars,
        },
        {
          env: deps.env,
          autoIndex: false,
        },
      );
      if (!result.ok) return failureResponse(result);
      return jsonResponse(result);
    }

    return jsonResponse(
      {
        ok: false,
        code: ERROR_CODES.notFound,
        message: `找不到 API 路徑：${method} ${pathname}`,
        nextAction: "請確認請求路徑與 HTTP 方法。",
        data: {},
      },
      404,
    );
  } catch (error) {
    return errorResponse(error);
  }
}
