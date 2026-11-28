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
  type ProjectContext,
  type WorkStatus,
} from "../../../src/domain/index.ts";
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
import { readTranscriptSession } from "../../../src/transcripts/read.ts";
import { searchTranscripts } from "../../../src/transcripts/search.ts";
import { TRANSCRIPT_SOURCES } from "../../../src/transcripts/types.ts";
import { createWork, getWorkDetail, listWorks, updateWork } from "../../../src/work/crud.ts";
import { completeWork, reviewWork } from "../../../src/work/lifecycle.ts";
import { errorResponse, failureResponse, jsonResponse } from "./errors.ts";
import { mapEventRow, type EventFeedItem, type RealtimeHub } from "./watcher.ts";

export interface ApiDependencies {
  db: () => Database;
  env: NodeJS.ProcessEnv;
  realtime: RealtimeHub;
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

function buildAgentPresence(db: Database, projectId: string) {
  const workCounts = db
    .query<
      { owner: string; status: string; cnt: number; latest_at: string },
      [string]
    >(
      `SELECT owner, status, COUNT(*) AS cnt, MAX(updated_at) AS latest_at
       FROM work_items
       WHERE project_id = ? AND status IN ('in_progress', 'review', 'blocked')
       GROUP BY owner, status`,
    )
    .all(projectId);

  const recentEvents = db
    .query<
      {
        actor: string;
        actor_model: string | null;
        kind: string;
        summary: string | null;
        work_id: string | null;
        created_at: string;
      },
      [string]
    >(
      `SELECT actor, actor_model, kind, summary, work_id, created_at
       FROM events
       WHERE project_id = ?
       ORDER BY sequence DESC
       LIMIT 120`,
    )
    .all(projectId);

  const map = new Map<
    string,
    {
      actor: string;
      model: string | null;
      inProgress: number;
      review: number;
      blocked: number;
      lastSeenAt: string;
      lastSummary: string | null;
      lastWorkId: string | null;
      lastEventKind: string | null;
    }
  >();

  for (const row of workCounts) {
    const existing = map.get(row.owner) ?? {
      actor: row.owner,
      model: null,
      inProgress: 0,
      review: 0,
      blocked: 0,
      lastSeenAt: row.latest_at,
      lastSummary: null,
      lastWorkId: null,
      lastEventKind: null,
    };
    if (row.status === "in_progress") existing.inProgress += row.cnt;
    if (row.status === "review") existing.review += row.cnt;
    if (row.status === "blocked") existing.blocked += row.cnt;
    if (row.latest_at > existing.lastSeenAt) existing.lastSeenAt = row.latest_at;
    map.set(row.owner, existing);
  }

  for (const event of recentEvents) {
    const existing = map.get(event.actor);
    if (!existing) {
      map.set(event.actor, {
        actor: event.actor,
        model: event.actor_model,
        inProgress: 0,
        review: 0,
        blocked: 0,
        lastSeenAt: event.created_at,
        lastSummary: event.summary,
        lastWorkId: event.work_id,
        lastEventKind: event.kind,
      });
    } else if (!existing.lastEventKind) {
      existing.model = existing.model ?? event.actor_model;
      existing.lastSummary = event.summary;
      existing.lastWorkId = event.work_id;
      existing.lastEventKind = event.kind;
      if (event.created_at > existing.lastSeenAt) existing.lastSeenAt = event.created_at;
    }
  }

  return [...map.values()].sort((a, b) => {
    const aActive = a.inProgress + a.review + a.blocked;
    const bActive = b.inProgress + b.review + b.blocked;
    if (aActive !== bActive) return bActive - aActive;
    return b.lastSeenAt.localeCompare(a.lastSeenAt);
  });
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
      name: project.rootPath.split("/").filter(Boolean).pop() ?? project.projectId,
      counts,
      activeCount,
      lastEventAt: eventMeta?.lastEventAt ?? project.updatedAt,
      latestSequence: eventMeta?.latestSequence ?? 0,
    };
  });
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
  const items = [];

  for (const row of rows) {
    const entry = rowToKnowledgeEntry(row);
    let contentPreview = "";
    try {
      const version = requireKnowledgeVersion(db, entry.id, entry.currentVersion);
      contentPreview = readKnowledgeSnapshot(version.snapshotPath, version.sha256, storeOptions);
    } catch {
      contentPreview = "";
    }

    if (query) {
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
    }

    items.push({
      ...entry,
      snippet: contentPreview.slice(0, 220),
    });
    if (items.length >= limit) break;
  }

  return { items, total: items.length };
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
        const limit = parseIntParam(url.searchParams.get("limit"), 100, 1, 200);
        const search = url.searchParams.get("search")?.trim().toLowerCase() || "";

        const result = listWorks(db, projectId, {
          status: statuses,
          owner,
          kind,
          label,
          parentId,
          limit,
        });

        const items = search
          ? result.items.filter((item) => {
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
            })
          : result.items;

        const agents = buildAgentPresence(db, projectId);
        return jsonResponse({
          ok: true,
          data: {
            items,
            nextCursor: result.nextCursor,
            agents,
          },
        });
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
        if (body.layer === "project" && body.projectId) {
          projectContextFor(db, body.projectId);
        }
        const entry = createKnowledgeEntry(
          db,
          {
            knowledgeId: body.knowledgeId,
            layer: body.layer,
            projectId: body.layer === "project" ? (body.projectId ?? null) : null,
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
            reason: body.reason ?? "從 SmileWork Studio 建立",
          },
          storeOptions,
        );
        deps.realtime.notifyMutation(["knowledge"], entry.projectId);
        return jsonResponse({ ok: true, summary: "知識已建立。", data: { entry } }, 201);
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
      const entry = setKnowledgeEntryStatus(deps.db(), entryId, {
        status: body.status,
        expectedVersion: body.expectedVersion,
        actor: actor.name,
        actorModel: actor.model,
      });
      deps.realtime.notifyMutation(["knowledge"], entry.projectId);
      return jsonResponse({ ok: true, summary: "知識狀態已更新。", data: { entry } });
    }

    // /api/knowledge/:entryId/revert
    const knowledgeRevertMatch = pathname.match(/^\/api\/knowledge\/([^/]+)\/revert$/);
    if (knowledgeRevertMatch && method === "POST") {
      const entryId = parseEntryId(knowledgeRevertMatch[1]!);
      const body = revertKnowledgeSchema.parse(await parseJsonBody(req));
      const actor = resolveRequestActor(req, deps.env);
      const storeOptions = { storeRoot: smileworkKnowledgeStorePath(deps.env) };
      const result = restoreKnowledgeVersion(
        deps.db(),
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
      deps.realtime.notifyMutation(["knowledge"], result.entry.projectId);
      return jsonResponse({ ok: true, summary: `已還原至版本 v${body.version}。`, data: result });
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
        const entry = updateKnowledgeEntry(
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
            reason: body.reason ?? "從 SmileWork Studio 更新",
            actor: actor.name,
            actorModel: actor.model,
          },
          storeOptions,
        );
        deps.realtime.notifyMutation(["knowledge"], entry.projectId);
        return jsonResponse({ ok: true, summary: "知識已更新。", data: { entry } });
      }
    }

    // /api/signals
    if (pathname === "/api/signals") {
      const db = deps.db();
      if (method === "GET") {
        const scope = (url.searchParams.get("scope") ?? "all") as "project" | "global" | "all";
        const projectId = url.searchParams.get("projectId")?.trim() || null;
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
        if (body.scope === "project" && body.projectId) {
          projectContextFor(db, body.projectId);
        }
        const result = createSignal(db, {
          projectId: body.scope === "project" ? (body.projectId ?? null) : null,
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
