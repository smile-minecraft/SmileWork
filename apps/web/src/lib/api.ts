import type {
  EventItem,
  EvidenceOutputPayload,
  KnowledgeDetailPayload,
  KnowledgeEntryView,
  KnowledgeKind,
  KnowledgeLayer,
  KnowledgeStatus,
  KnowledgeType,
  LiveAgentsSnapshot,
  ProjectSummary,
  ReviewVerdict,
  RiskLevel,
  ScoreReport,
  ScoreRole,
  SignalKind,
  SignalScope,
  SignalStatus,
  SignalView,
  TranscriptHit,
  TranscriptTurn,
  TelemetryRunsPayload,
  WorkDetailPayload,
  WorkItemView,
  WorkKind,
  WorkPriority,
  WorkStatus,
} from "./types";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly nextAction: string;
  readonly data: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    nextAction = "",
    data: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.nextAction = nextAction;
    this.data = data;
  }
}

let currentActor = "human";

export function setApiActor(actor: string): void {
  const cleaned = actor.trim();
  currentActor = cleaned || "human";
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("x-smilework-actor", currentActor);
  headers.set("x-smilework-model", "web-ui");
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  const res = await fetch(path, { ...init, headers });
  const json = (await res.json().catch(() => null)) as
    | { ok?: boolean; data?: T; code?: string; message?: string; nextAction?: string }
    | null;

  if (!res.ok || !json || json.ok === false) {
    throw new ApiError(
      res.status,
      json?.code ?? `HTTP_${res.status}`,
      json?.message ?? `請求失敗（HTTP ${res.status}）`,
      json?.nextAction ?? "",
      (json?.data as Record<string, unknown>) ?? {},
    );
  }
  return json.data as T;
}

export const api = {
  getStatus: () =>
    request<{
      version: { name: string; version: string };
      database: { path: string; sizeBytes: number; schemaVersion: number };
      transcripts: { status: string; sizeBytes: number | null };
      realtimeClients: number;
      smileworkHome: string;
    }>("/api/status"),

  liveAgents: () => request<LiveAgentsSnapshot>("/api/agents/live"),

  getScores: (params: {
    role: ScoreRole;
    projectId?: string;
    since?: string;
    groupBy?: string[];
    comparePrefix?: [string, string];
  }) => {
    const qs = new URLSearchParams();
    qs.set("role", params.role);
    if (params.projectId) qs.set("projectId", params.projectId);
    if (params.since) qs.set("since", params.since);
    if (params.groupBy && params.groupBy.length > 0) {
      qs.set("groupBy", params.groupBy.join(","));
    }
    if (params.comparePrefix) {
      qs.append("comparePrefix", params.comparePrefix[0]);
      qs.append("comparePrefix", params.comparePrefix[1]);
    }
    return request<ScoreReport>(`/api/scores?${qs.toString()}`);
  },

  listTelemetryRuns: (params: { workId?: string; projectId?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.workId) qs.set("workId", params.workId);
    if (params.projectId) qs.set("projectId", params.projectId);
    qs.set("limit", String(params.limit ?? 50));
    return request<TelemetryRunsPayload>(`/api/telemetry/runs?${qs.toString()}`);
  },

  listProjects: () => request<{ projects: ProjectSummary[] }>("/api/projects"),

  listWorks: (
    projectId: string,
    params: { status?: string; owner?: string; kind?: string; search?: string } = {},
  ) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set("status", params.status);
    if (params.owner) qs.set("owner", params.owner);
    if (params.kind) qs.set("kind", params.kind);
    if (params.search) qs.set("search", params.search);
    qs.set("limit", "200");
    return request<{ items: WorkItemView[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/works?${qs.toString()}`,
    );
  },

  getWorkDetail: (projectId: string, workId: string) =>
    request<WorkDetailPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/works/${encodeURIComponent(workId)}`,
    ),

  createWork: (
    projectId: string,
    body: {
      kind: WorkKind;
      title: string;
      objective?: string;
      nonGoals?: string[];
      scopePaths?: string[];
      acceptance?: string[];
      dependsOn?: string[];
      priority?: WorkPriority;
      risk?: RiskLevel;
      labels?: string[];
      owner?: string;
    },
  ) =>
    request<{ work: WorkItemView }>(
      `/api/projects/${encodeURIComponent(projectId)}/works`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  updateWork: (
    projectId: string,
    workId: string,
    body: {
      expectedVersion: number;
      title?: string;
      objective?: string | null;
      nonGoals?: string[];
      scopePaths?: string[];
      acceptance?: string[];
      status?: WorkStatus;
      owner?: string;
      priority?: WorkPriority;
      risk?: RiskLevel | null;
      labels?: string[];
      addDependsOn?: string[];
      removeDependsOn?: string[];
      takeover?: boolean;
      evidence?: Array<{
        kind: "note" | "handoff" | "ruling" | "link" | "output" | "verify_run";
        summary: string;
        output?: string;
        url?: string;
        details?: Record<string, unknown>;
      }>;
    },
  ) =>
    request<{ work: WorkItemView }>(
      `/api/projects/${encodeURIComponent(projectId)}/works/${encodeURIComponent(workId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),

  reviewWork: (
    projectId: string,
    workId: string,
    body: { expectedVersion: number; verdict: ReviewVerdict; note?: string; reviewer?: string },
  ) =>
    request<{ workId: string; version: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/works/${encodeURIComponent(workId)}/review`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  completeWork: (
    projectId: string,
    workId: string,
    body: {
      expectedVersion: number;
      acceptance: Array<{ criterion: string; met: boolean; evidenceIds: string[] }>;
      note?: string;
    },
  ) =>
    request<{ work: WorkItemView }>(
      `/api/projects/${encodeURIComponent(projectId)}/works/${encodeURIComponent(workId)}/complete`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  getEvidenceOutput: (projectId: string, workId: string, evidenceId: string) =>
    request<EvidenceOutputPayload>(
      `/api/projects/${encodeURIComponent(projectId)}/works/${encodeURIComponent(workId)}/evidence/${encodeURIComponent(evidenceId)}/output`,
    ),

  listEvents: (projectId: string, limit = 80) =>
    request<{ events: EventItem[]; latestSequence: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/events?limit=${limit}`,
    ),

  listKnowledge: (params: {
    projectId?: string;
    scope?: "all" | "project" | "global";
    kind?: string;
    status?: string;
    query?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params.projectId) qs.set("projectId", params.projectId);
    if (params.scope) qs.set("scope", params.scope);
    if (params.kind) qs.set("kind", params.kind);
    if (params.status) qs.set("status", params.status);
    if (params.query) qs.set("query", params.query);
    return request<{ items: KnowledgeEntryView[]; total: number }>(
      `/api/knowledge?${qs.toString()}`,
    );
  },

  getKnowledge: (entryId: number, version?: number) => {
    const qs = version ? `?version=${version}` : "";
    return request<KnowledgeDetailPayload>(`/api/knowledge/${entryId}${qs}`);
  },

  diffKnowledge: (entryId: number, version: number) =>
    request<{ entryId: number; version: number; previousVersion: number | null; diff: string }>(
      `/api/knowledge/${entryId}/diff?version=${version}`,
    ),

  createKnowledge: (body: {
    knowledgeId: string;
    layer: KnowledgeLayer;
    projectId?: string | null;
    kind: KnowledgeKind;
    type: KnowledgeType;
    title: string;
    description?: string;
    pinned?: boolean;
    tags?: string[];
    scopePaths?: string[];
    content: string;
    reason?: string;
  }) =>
    request<{ entry: KnowledgeEntryView }>("/api/knowledge", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateKnowledge: (
    entryId: number,
    body: {
      expectedVersion?: number;
      title?: string;
      description?: string;
      pinned?: boolean;
      tags?: string[];
      scopePaths?: string[];
      content: string;
      reason?: string;
    },
  ) =>
    request<{ entry: KnowledgeEntryView }>(`/api/knowledge/${entryId}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  setKnowledgeStatus: (entryId: number, status: KnowledgeStatus, expectedVersion?: number) =>
    request<{ entry: KnowledgeEntryView }>(`/api/knowledge/${entryId}/status`, {
      method: "POST",
      body: JSON.stringify({ status, expectedVersion }),
    }),

  revertKnowledge: (entryId: number, version: number, expectedVersion?: number, reason?: string) =>
    request<{ entry: KnowledgeEntryView }>(`/api/knowledge/${entryId}/revert`, {
      method: "POST",
      body: JSON.stringify({ version, expectedVersion, reason }),
    }),

  listSignals: (params: {
    projectId?: string;
    scope?: "all" | "project" | "global";
    status?: SignalStatus;
    kind?: SignalKind;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params.projectId) qs.set("projectId", params.projectId);
    if (params.scope) qs.set("scope", params.scope);
    if (params.status) qs.set("status", params.status);
    if (params.kind) qs.set("kind", params.kind);
    if (params.limit) qs.set("limit", String(params.limit));
    return request<{ signals: SignalView[]; total: number; hasMore: boolean }>(
      `/api/signals?${qs.toString()}`,
    );
  },

  createSignal: (body: {
    projectId?: string | null;
    scope: SignalScope;
    kind: SignalKind;
    content: string;
    workId?: string | null;
    refs?: string[];
  }) =>
    request<{ signal: SignalView }>("/api/signals", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  markSignals: (body: { ids: string[]; status: SignalStatus; reason?: string }) =>
    request<{ signals: SignalView[] }>("/api/signals/mark", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  searchTranscripts: (params: {
    query: string;
    projectPath?: string;
    source?: string;
    limit?: number;
  }) => {
    const qs = new URLSearchParams();
    qs.set("query", params.query);
    if (params.projectPath) qs.set("projectPath", params.projectPath);
    if (params.source) qs.set("source", params.source);
    qs.set("limit", String(params.limit ?? 20));
    return request<{
      hits: TranscriptHit[];
      index: { ready: boolean; building: boolean; lastIndexedAt: string | null };
    }>(`/api/transcripts/search?${qs.toString()}`);
  },

  readTranscriptSession: (sessionRef: string, fromTurn = 1, maxTurns = 15) => {
    const qs = new URLSearchParams({
      sessionRef,
      fromTurn: String(fromTurn),
      maxTurns: String(maxTurns),
    });
    return request<{
      sessionRef: string;
      source: string;
      projectPath: string | null;
      turns: TranscriptTurn[];
      nextTurn: number | null;
      truncated: boolean;
    }>(`/api/transcripts/session?${qs.toString()}`);
  },
};
