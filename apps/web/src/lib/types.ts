export type WorkStatus = "open" | "in_progress" | "blocked" | "review" | "done" | "cancelled";
export type WorkKind = "task" | "plan";
export type WorkPriority = "low" | "normal" | "high";
export type RiskLevel = "low" | "medium" | "high";
export type ReviewVerdict = "approve" | "concerns" | "reject";

export interface ProjectSummary {
  projectId: string;
  name: string;
  rootPath: string;
  commonDir: string;
  createdAt: string;
  updatedAt: string;
  lastSeenAt: string;
  counts: Record<WorkStatus, number>;
  activeCount: number;
  lastEventAt: string;
  latestSequence: number;
  worktrees: Array<{
    projectId: string;
    worktreePath: string;
    gitDir: string | null;
  }>;
}

export interface LiveAgentTask {
  projectId: string;
  projectName: string;
  projectPath: string;
  workId: string;
  title: string;
  status: WorkStatus;
  lastActivityAt: string;
  lastSummary: string | null;
  /** 執行這項工作的子會話；未綁定租約時為 null。 */
  workerSessionId?: string | null;
  /** 工作綁定的 git worktree；未綁定時為 null。 */
  worktreePath?: string | null;
  /** 租約到期時間；未綁定租約時為 null。 */
  leaseExpiresAt?: string | null;
}

export interface LiveAgent {
  actor: string;
  model: string | null;
  lastActivityAt: string;
  tasks: LiveAgentTask[];
}

export interface LiveAgentsSnapshot {
  generatedAt: string;
  windowMinutes: number;
  agents: LiveAgent[];
}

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

export interface WorkItemView {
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
  resolution: "completed" | "failed" | "abandoned" | null;
  risk: RiskLevel | null;
  priority: string;
  labels: string[];
  owner: string;
  dependsOn: string[];
  review: WorkReview | null;
  acceptanceResults: AcceptanceResults | null;
  baseCommit: string | null;
  completedCommit?: string | null;
  workerSessionId?: string | null;
  leaseExpiresAt?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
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

export interface EventItem {
  eventId: string;
  projectId: string;
  sequence: number;
  kind: string;
  actor: string;
  actorModel: string | null;
  workId: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  resolution: string | null;
  summary: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

export interface WorkDetailPayload {
  work: WorkItemView;
  evidence: EvidenceView[];
  handoff: {
    summary: string;
    actor: string;
    createdAt: string;
    currentState?: string;
    decisions?: string[];
    nextSteps?: string[];
    unverified?: string[];
  } | null;
  rulings: Array<{
    summary: string;
    actor: string;
    createdAt: string;
    decision?: string;
    rationale?: string;
    costIfWrong?: string;
  }>;
  relatedKnowledge: Array<{
    knowledgeId: string;
    type: string;
    title: string;
    description: string;
  }>;
  brief: string;
  events: EventItem[];
}

export interface EvidenceOutputPayload {
  evidenceId: string;
  summary: string;
  command: string | null;
  exitCode: number | null;
  durationMs: number | null;
  outputPath: string | null;
  content: string;
  truncated: boolean;
  totalBytes: number;
}

export type KnowledgeKind = "memory" | "skill" | "document";
export type KnowledgeType = "decision" | "reference" | "lesson" | "pitfall" | "preference" | "document";
export type KnowledgeLayer = "project" | "global";
export type KnowledgeStatus = "active" | "retired";

export interface KnowledgeEntryView {
  id: number;
  knowledgeId: string;
  layer: KnowledgeLayer;
  projectId: string | null;
  kind: KnowledgeKind;
  type: KnowledgeType;
  title: string;
  description: string;
  pinned: boolean;
  source: string;
  tags: string[];
  scopePaths: string[];
  status: KnowledgeStatus;
  currentVersion: number;
  version: number;
  workId: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
  snippet?: string;
}

export interface KnowledgeVersionView {
  entryId: number;
  version: number;
  sha256: string;
  bytes: number;
  snapshotPath: string;
  actor: string;
  actorModel: string | null;
  reason: string | null;
  sourceSignalIds: string[];
  workId: string | null;
  createdAt: string;
}

export interface KnowledgeDetailPayload {
  entry: KnowledgeEntryView;
  version: KnowledgeVersionView;
  content: string;
  versions: KnowledgeVersionView[];
  usage: {
    readCount: number;
    lastReadAt: string | null;
  };
}

export type SignalKind = "correction" | "failure" | "fix" | "review-reject" | "lesson" | "other";
export type SignalStatus = "new" | "consumed" | "dismissed";
export type SignalScope = "project" | "global";

export interface SignalView {
  signalId: string;
  projectId: string | null;
  scope: SignalScope;
  kind: SignalKind;
  content: string;
  status: SignalStatus;
  workId: string | null;
  refs: string[];
  resultRefs: string[];
  reason: string | null;
  actor: string;
  actorModel: string | null;
  createdAt: string;
  updatedAt: string;
  updatedBy: string | null;
}

export interface TranscriptHit {
  source: string;
  sessionRef: string;
  projectPath: string | null;
  turn: number;
  role: string;
  snippet: string;
  at: string | null;
}

export interface TranscriptTurn {
  turn: number;
  role: string;
  text: string;
  toolName: string | null;
  at: string | null;
}

export type DirtyScope = "projects" | "work" | "knowledge" | "signals" | "telemetry";

export type ScoreRole = "worker" | "orchestrator";

export interface ScoreComponent {
  key: string;
  label: string;
  weight: number;
  value: number | null;
}

export interface ScoreDimension {
  key: string;
  label: string;
  weight: number;
  score: number | null;
  components: ScoreComponent[];
}

export interface ScoreDrilldown {
  workIds: string[];
  truncated: boolean;
}

export interface ScoreSliceMetrics {
  linkedWorkCount: number | null;
  passedWorkCount: number | null;
  totalUncachedInputTokens: number | null;
  avgUncachedInputTokensPerPassedWork: number | null;
  delegatedClosedCount: number | null;
  leftOpenWorkCount: number | null;
  completedWorkCount: number | null;
  planCostRaw: number | null;
  planCostMedian: number | null;
}

export interface ScoreSlice {
  key: string;
  labels: Record<string, string | null>;
  sampleSize: number;
  lowSample: boolean;
  score: number | null;
  dimensions: ScoreDimension[];
  metrics: ScoreSliceMetrics;
  drilldown: ScoreDrilldown;
}

export interface ScoreReport {
  role: ScoreRole;
  generatedAt: string;
  groupBy: string[];
  filters: {
    since: string | null;
    projectId: string | null;
    comparePrefix: [string, string] | null;
  };
  slices: ScoreSlice[];
  planCostMedian: number | null;
}

/** `GET /api/telemetry/runs` 的單筆執行紀錄；欄位與後端 camelCase 回應一致。 */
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

export interface TelemetryRunsPayload {
  runs: TelemetryRunSummary[];
  completedCommit: string | null;
}
