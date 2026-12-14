import type { Database } from "bun:sqlite";
import { ERROR_CODES, SmileworkError } from "../shared/errors.ts";
import { parseStoredObject } from "../shared/stored-json.ts";
import { nowIso } from "../shared/time.ts";
import { SCOPE_OVERRIDE_EXEMPTION } from "../verify/diff-hygiene.ts";
import { ACCEPTANCE_CHANGE_KEYWORD } from "../work/gates.ts";

/**
 * 確定性雙視角評分引擎：所有數字都只來自 SQLite 內的事實，不呼叫模型、不連網。
 *
 * - Worker 視角聚合 `run_telemetry`，回答「模型／Harness 該不該換」。
 * - Orchestrator 視角聚合 `work_items`、`events`、`evidence` 與 `run_telemetry`，
 *   回答「主代理拆單的方式對不對」。
 *
 * 任何比例的分母為 0 時該子項回 `null`，總分只在非 null 的子項／維度上重新正規化，
 * 避免把「沒有資料」誤算成 0 分。分數範圍 0–100，四捨五入到小數一位。
 */

export type ScoreRole = "worker" | "orchestrator";

export const WORKER_GROUP_FIELDS = ["harness", "model", "profile", "promptPrefixHash"] as const;
export const ORCHESTRATOR_GROUP_FIELDS = ["createdBy", "createdByModel", "planId"] as const;

export type WorkerGroupField = (typeof WORKER_GROUP_FIELDS)[number];
export type OrchestratorGroupField = (typeof ORCHESTRATOR_GROUP_FIELDS)[number];

export const DEFAULT_WORKER_GROUP_BY: readonly WorkerGroupField[] = ["harness", "model", "profile"];
export const DEFAULT_ORCHESTRATOR_GROUP_BY: readonly OrchestratorGroupField[] = ["createdBy"];

/** 低於這個樣本數的切片會被標記 lowSample。 */
export const LOW_SAMPLE_THRESHOLD = 5;

/**
 * 中止類 stop_reason：代表這次執行沒有正常收斂。
 *
 * WorkBee v0.4.0 另外會回報 stalled（進度停滯）與 context_exhausted（上下文用盡），
 * 兩者同樣是異常結束，不能算成正常收斂。
 */
export const ABORT_STOP_REASONS = [
  "loop_breaker",
  "timeout",
  "failed",
  "policy_denied",
  "stalled",
  "context_exhausted",
] as const;

/** 子項分數；`value` 為 0–1 的比例，分母為 0 時是 null。 */
export interface ScoreComponent {
  readonly key: string;
  readonly label: string;
  /** 這個子項在維度內的配分（0–100），只用於非 null 子項的重新正規化。 */
  readonly weight: number;
  readonly value: number | null;
}

export interface ScoreDimension {
  readonly key: string;
  readonly label: string;
  /** 維度在總分內的權重（0–1）。 */
  readonly weight: number;
  /** 0–100，小數一位；沒有任何子項有資料時為 null。 */
  readonly score: number | null;
  readonly components: readonly ScoreComponent[];
}

export interface ScoreDrilldown {
  readonly workIds: readonly string[];
  readonly truncated: boolean;
}

/** 兩種視角共用的指標欄位；不適用於該視角的欄位固定為 null。 */
export interface ScoreSliceMetrics {
  /** worker：切片內關聯到工作的 run 對應的不同工作數。 */
  readonly linkedWorkCount: number | null;
  /** worker：一次通過的工作數（也是 uncached token 平均的分母）。 */
  readonly passedWorkCount: number | null;
  /** worker：切片內所有 run 的 Σ max(input_tokens − cache_read_tokens, 0)。 */
  readonly totalUncachedInputTokens: number | null;
  /** worker：Σ uncached / 通過的工作數。 */
  readonly avgUncachedInputTokensPerPassedWork: number | null;
  /** orchestrator：已結案且 owner ≠ created_by 的工作數。 */
  readonly delegatedClosedCount: number | null;
  /** orchestrator：離開 open 的工作數（Spec Stability 的分母）。 */
  readonly leftOpenWorkCount: number | null;
  /** orchestrator：done 且 resolution=completed 的工作數（Plan Cost 的分母）。 */
  readonly completedWorkCount: number | null;
  /**
   * orchestrator：本切片原始單位成本（uncached tokens / done 且 completed 的工作數）。
   * 切片內完全沒有關聯遙測時是 null：代表「沒有資料」，而不是「成本 0」。
   */
  readonly planCostRaw: number | null;
  /** orchestrator：專案內各切片原始值的中位數，標準化用。 */
  readonly planCostMedian: number | null;
}

export interface ScoreSlice {
  /** 穩定鍵，例如 `harness=workbee|model=gpt-5`。 */
  readonly key: string;
  readonly labels: Readonly<Record<string, string | null>>;
  readonly sampleSize: number;
  readonly lowSample: boolean;
  /** 0–100，小數一位；所有維度都沒有資料時為 null。 */
  readonly score: number | null;
  readonly dimensions: readonly ScoreDimension[];
  readonly metrics: ScoreSliceMetrics;
  readonly drilldown: ScoreDrilldown;
}

export interface ScoreReport {
  readonly role: ScoreRole;
  readonly generatedAt: string;
  readonly groupBy: readonly string[];
  readonly filters: {
    readonly since: string | null;
    readonly projectId: string | null;
    readonly comparePrefix: readonly [string, string] | null;
  };
  readonly slices: readonly ScoreSlice[];
  /** orchestrator 的專案內原始單位成本中位數；worker 固定為 null。 */
  readonly planCostMedian: number | null;
}

export interface ComputeScoresOptions {
  readonly role: ScoreRole;
  /** ISO 時間；worker 比對 ended_at，orchestrator 比對 work_items.created_at。 */
  readonly since?: string | null;
  /** 限定單一專案；省略時跨專案聚合。 */
  readonly projectId?: string | null;
  /** 切片欄位；省略時用該視角的預設組合。 */
  readonly groupBy?: readonly string[] | null;
  /** 只回這兩個 promptPrefixHash 的切片並排；僅 worker 視角。 */
  readonly comparePrefix?: readonly [string, string] | null;
}

interface RunRow {
  readonly run_id: string;
  readonly work_id: string | null;
  readonly harness: string;
  readonly model: string;
  readonly profile: string | null;
  readonly prompt_prefix_hash: string | null;
  readonly stop_reason: string;
  readonly steps: number;
  readonly max_steps: number;
  readonly input_tokens: number;
  readonly cache_read_tokens: number;
  readonly prefix_drift_count: number;
  readonly output_spill_count: number;
  readonly codemode_exec_calls: number;
  readonly preflight_rejects: number;
  readonly sandbox_oom_kills: number;
  readonly sandbox_timeouts: number;
  readonly policy_denies: number;
}

interface WorkStatusRow {
  readonly work_id: string;
  readonly status: string;
  readonly resolution: string | null;
}

interface OrchestratorWorkRow extends WorkStatusRow {
  readonly owner: string;
  readonly created_by: string;
  readonly created_by_model: string | null;
  readonly plan_id: string | null;
}

interface WorkEventRow {
  readonly work_id: string;
  readonly kind: string;
  readonly from_status: string | null;
  readonly to_status: string | null;
  readonly details: string | null;
}

/** 四捨五入到小數一位；先加一個極小值，避免 60.25 這種值被浮點誤差捨掉。 */
function round1(value: number): number {
  return Math.round(value * 10 + 1e-9) / 10;
}

/**
 * 加權快取命中率，一律落在 [0, 1]。
 *
 * WorkBee 的 Anthropic Messages protocol 回報的 `tokens.input` 不含 cache_read，
 * 直接用 cacheReadTokens / inputTokens 會大於 1、讓快取子分數破百；分母取兩者的
 * 較大值，等價於把比例夾在 1 以內，同時保留 tokens.input 已含 cache_read 的
 * protocol（OpenAI 風格）原本的算法。
 */
function cacheHitRate(inputTokens: number, cacheReadTokens: number): number | null {
  const promptTokens = Math.max(inputTokens, cacheReadTokens);
  if (promptTokens <= 0) return null;
  return cacheReadTokens / promptTokens;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** 非 null 子項按配分重新正規化；全部為 null 時回 null。 */
function scoreComponents(components: readonly ScoreComponent[]): number | null {
  let weighted = 0;
  let weights = 0;
  for (const component of components) {
    if (component.value === null) continue;
    weighted += component.value * component.weight;
    weights += component.weight;
  }
  if (weights === 0) return null;
  return round1((weighted / weights) * 100);
}

/** 非 null 維度按權重重新正規化；全部為 null 時回 null。 */
function scoreDimensions(dimensions: readonly ScoreDimension[]): number | null {
  let weighted = 0;
  let weights = 0;
  for (const dimension of dimensions) {
    if (dimension.score === null) continue;
    weighted += dimension.score * dimension.weight;
    weights += dimension.weight;
  }
  if (weights === 0) return null;
  return round1(weighted / weights);
}

function compareText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function sliceKey(labels: Readonly<Record<string, string | null>>, order: readonly string[]): string {
  return order.map((field) => `${field}=${labels[field] ?? "∅"}`).join("|");
}

/** 事件 details 一律走專案的嚴格 JSON 解析，壞資料回 INTERNAL_ERROR 而不是被當成空值。 */
function parseEventDetails(workId: string, details: string | null): Record<string, unknown> {
  const parsed = parseStoredObject(details, {
    entity: "工作",
    id: workId,
    field: "events.details",
  });
  return parsed ?? {};
}

/** 收集 ruling 與 acceptance_changed 事件裡可用來比對豁免關鍵字的文字。 */
function rulingText(details: Record<string, unknown>): string {
  const parts: string[] = [];
  const collect = (source: Record<string, unknown>): void => {
    for (const key of ["decision", "rationale", "costIfWrong"]) {
      const value = source[key];
      if (typeof value === "string") parts.push(value);
    }
  };
  collect(details);
  const nested = details.ruling;
  if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
    collect(nested as Record<string, unknown>);
  }
  return parts.join("\n");
}

/** 與 diff-hygiene 的 mentions 一致：關鍵字必須是獨立詞，避免誤判含相同字串的長詞。 */
function mentionsToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, "i").test(text);
}

function normalizeSince(since: string | null | undefined): string | null {
  if (since === null || since === undefined) return null;
  const trimmed = since.trim();
  if (trimmed === "") return null;
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    throw new SmileworkError(
      ERROR_CODES.validation,
      `since 不是可解析的時間：${since}`,
      "改用 ISO 時間（例如 2026-12-01T00:00:00.000Z），或由 CLI 先解析 7d／24h／30m。",
      { since },
    );
  }
  return new Date(timestamp).toISOString();
}

function normalizeGroupBy(
  role: ScoreRole,
  groupBy: readonly string[] | null | undefined,
  comparePrefix: readonly [string, string] | null,
): readonly string[] {
  const allowed: readonly string[] =
    role === "worker" ? WORKER_GROUP_FIELDS : ORCHESTRATOR_GROUP_FIELDS;
  if (comparePrefix !== null) return ["promptPrefixHash"];
  const requested = groupBy === null || groupBy === undefined ? [] : [...groupBy];
  if (requested.length === 0) {
    return role === "worker" ? [...DEFAULT_WORKER_GROUP_BY] : [...DEFAULT_ORCHESTRATOR_GROUP_BY];
  }
  const seen = new Set<string>();
  for (const field of requested) {
    if (!allowed.includes(field)) {
      throw new SmileworkError(
        ERROR_CODES.validation,
        `${role} 視角不支援 groupBy 欄位：${field}`,
        `可用欄位：${allowed.join("、")}。`,
        { role, field, allowed },
      );
    }
    if (seen.has(field)) {
      throw new SmileworkError(
        ERROR_CODES.validation,
        `groupBy 欄位重複：${field}`,
        "每個切片欄位只能出現一次。",
        { role, field },
      );
    }
    seen.add(field);
  }
  return requested;
}

function normalizeComparePrefix(
  role: ScoreRole,
  comparePrefix: readonly [string, string] | null | undefined,
): readonly [string, string] | null {
  if (comparePrefix === null || comparePrefix === undefined) return null;
  if (role !== "worker") {
    throw new SmileworkError(
      ERROR_CODES.validation,
      "comparePrefix 只支援 worker 視角。",
      "orchestrator 視角請改用 --group-by，不要帶 --compare-prefix。",
      { role },
    );
  }
  if (comparePrefix.length !== 2) {
    throw new SmileworkError(
      ERROR_CODES.validation,
      "comparePrefix 必須剛好兩個 promptPrefixHash。",
      "用法：--compare-prefix <hashA> <hashB>。",
      { comparePrefix },
    );
  }
  const [left, right] = comparePrefix;
  if (left.trim() === "" || right.trim() === "") {
    throw new SmileworkError(
      ERROR_CODES.validation,
      "comparePrefix 不接受空字串。",
      "兩個前綴雜湊都必須是實際寫進遙測的 promptPrefixHash。",
      { comparePrefix },
    );
  }
  return [left.trim(), right.trim()];
}

function loadRuns(
  db: Database,
  since: string | null,
  projectId: string | null,
): readonly RunRow[] {
  const conditions: string[] = [];
  const params: string[] = [];
  if (since !== null) {
    conditions.push("ended_at >= ?");
    params.push(since);
  }
  if (projectId !== null) {
    conditions.push("project_id = ?");
    params.push(projectId);
  }
  const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
  return db
    .query<RunRow, string[]>(
      `SELECT run_id, work_id, harness, model, profile, prompt_prefix_hash, stop_reason,
              steps, max_steps, input_tokens, cache_read_tokens, prefix_drift_count,
              output_spill_count, codemode_exec_calls, preflight_rejects,
              sandbox_oom_kills, sandbox_timeouts, policy_denies
       FROM run_telemetry${where}
       ORDER BY run_id`,
    )
    .all(...params);
}

function loadWorks(
  db: Database,
  workIds: readonly string[],
): ReadonlyMap<string, WorkStatusRow> {
  const map = new Map<string, WorkStatusRow>();
  const unique = [...new Set(workIds)];
  const batch = 400;
  for (let start = 0; start < unique.length; start += batch) {
    const chunk = unique.slice(start, start + batch);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .query<WorkStatusRow, string[]>(
        `SELECT work_id, status, resolution FROM work_items WHERE work_id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) map.set(row.work_id, row);
  }
  return map;
}

function loadWorkIdsWithFailingPressure(
  db: Database,
  workIds: readonly string[],
): ReadonlySet<string> {
  const failing = new Set<string>();
  const unique = [...new Set(workIds)];
  const batch = 400;
  for (let start = 0; start < unique.length; start += batch) {
    const chunk = unique.slice(start, start + batch);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .query<{ work_id: string }, string[]>(
        `SELECT DISTINCT work_id FROM evidence
         WHERE kind = 'command' AND server_issued = 1
           AND exit_code IS NOT NULL AND exit_code <> 0
           AND work_id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const row of rows) failing.add(row.work_id);
  }
  return failing;
}

function isPassedWork(work: WorkStatusRow, failing: ReadonlySet<string>): boolean {
  return (
    work.status === "done" && work.resolution === "completed" && !failing.has(work.work_id)
  );
}

interface WorkerBucket {
  readonly labels: Record<string, string | null>;
  readonly runs: RunRow[];
}

function workerSliceReport(
  bucket: WorkerBucket,
  groupBy: readonly string[],
  works: ReadonlyMap<string, WorkStatusRow>,
  failing: ReadonlySet<string>,
): ScoreSlice {
  const { runs } = bucket;
  const sampleSize = runs.length;

  const linked = new Map<string, WorkStatusRow>();
  let abortCount = 0;
  let drifting = 0;
  let lowSpill = 0;
  let cleanSandbox = 0;
  let efficientSteps = 0;
  let stepBudgeted = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let execCalls = 0;
  let preflightRejects = 0;
  let uncachedTokens = 0;
  const abortedWorkIds = new Set<string>();

  for (const run of runs) {
    if (run.work_id !== null) {
      const work = works.get(run.work_id);
      if (work !== undefined) linked.set(run.work_id, work);
    }
    if ((ABORT_STOP_REASONS as readonly string[]).includes(run.stop_reason)) {
      abortCount += 1;
      if (run.work_id !== null) abortedWorkIds.add(run.work_id);
    }
    if (run.prefix_drift_count === 0) drifting += 1;
    if (run.output_spill_count <= 2) lowSpill += 1;
    if (
      run.sandbox_oom_kills === 0 &&
      run.sandbox_timeouts === 0 &&
      run.policy_denies === 0
    ) {
      cleanSandbox += 1;
    }
    // max_steps === 0 是 WorkBee v0.4.0 的 unlimited：沒有步數上限可以比較，
    // 不打進 stepEfficiency 的分母，避免不限步數的 run 被當成沒效率。
    if (run.max_steps > 0) {
      stepBudgeted += 1;
      if (run.steps <= run.max_steps * 0.75) efficientSteps += 1;
    }
    inputTokens += run.input_tokens;
    cacheReadTokens += run.cache_read_tokens;
    execCalls += run.codemode_exec_calls;
    preflightRejects += run.preflight_rejects;
    uncachedTokens += Math.max(0, run.input_tokens - run.cache_read_tokens);
  }

  const linkedWorkCount = linked.size;
  const passedWorkCount = [...linked.values()].filter((work) => isPassedWork(work, failing)).length;

  const firstPassRate = linkedWorkCount === 0 ? null : passedWorkCount / linkedWorkCount;
  const abortFreeRate = sampleSize === 0 ? null : 1 - abortCount / sampleSize;
  const weightedCacheHitRate = cacheHitRate(inputTokens, cacheReadTokens);
  const prefixStability = sampleSize === 0 ? null : drifting / sampleSize;
  const lowSpillBonus = sampleSize === 0 ? null : lowSpill / sampleSize;
  const preflightAttempts = execCalls + preflightRejects;
  const preflightPassRate =
    preflightAttempts === 0 ? null : 1 - preflightRejects / preflightAttempts;
  const sandboxCleanRate = sampleSize === 0 ? null : cleanSandbox / sampleSize;
  const stepEfficiency = stepBudgeted === 0 ? null : efficientSteps / stepBudgeted;

  const outcomeComponents: ScoreComponent[] = [
    { key: "firstPassRate", label: "一次通過率", weight: 70, value: firstPassRate },
    { key: "abortFreeRate", label: "非中止比例", weight: 30, value: abortFreeRate },
  ];
  const outcome: ScoreDimension = {
    key: "outcome",
    label: "Outcome（驗收品質）",
    weight: 0.5,
    score: scoreComponents(outcomeComponents),
    components: outcomeComponents,
  };
  const contextComponents: ScoreComponent[] = [
    {
      key: "weightedCacheHitRate",
      label: "加權快取命中率",
      weight: 60,
      value: weightedCacheHitRate,
    },
    { key: "prefixStability", label: "前綴穩定度", weight: 25, value: prefixStability },
    { key: "lowSpillBonus", label: "輸出溢流控制", weight: 15, value: lowSpillBonus },
  ];
  const contextCache: ScoreDimension = {
    key: "contextCache",
    label: "Context & Cache（快取與成本紀律）",
    weight: 0.3,
    score: scoreComponents(contextComponents),
    components: contextComponents,
  };
  const executionComponents: ScoreComponent[] = [
    { key: "preflightPassRate", label: "Preflight 通過率", weight: 50, value: preflightPassRate },
    { key: "sandboxCleanRate", label: "沙箱乾淨率", weight: 30, value: sandboxCleanRate },
    { key: "stepEfficiency", label: "步數效率", weight: 20, value: stepEfficiency },
  ];
  const execution: ScoreDimension = {
    key: "execution",
    label: "Execution（執行健康度）",
    weight: 0.2,
    score: scoreComponents(executionComponents),
    components: executionComponents,
  };
  const dimensions = [outcome, contextCache, execution];

  const drilldownIds = new Set<string>();
  for (const [workId, work] of linked) {
    if (!isPassedWork(work, failing)) drilldownIds.add(workId);
  }
  for (const workId of abortedWorkIds) drilldownIds.add(workId);
  const sortedDrilldown = [...drilldownIds].sort(compareText);

  return {
    key: sliceKey(bucket.labels, groupBy),
    labels: bucket.labels,
    sampleSize,
    lowSample: sampleSize < LOW_SAMPLE_THRESHOLD,
    score: scoreDimensions(dimensions),
    dimensions,
    metrics: {
      linkedWorkCount,
      passedWorkCount,
      totalUncachedInputTokens: uncachedTokens,
      avgUncachedInputTokensPerPassedWork:
        passedWorkCount === 0 ? null : uncachedTokens / passedWorkCount,
      delegatedClosedCount: null,
      leftOpenWorkCount: null,
      completedWorkCount: null,
      planCostRaw: null,
      planCostMedian: null,
    },
    drilldown: {
      workIds: sortedDrilldown.slice(0, 50),
      truncated: sortedDrilldown.length > 50,
    },
  };
}

function workerSliceLabels(
  run: RunRow,
  groupBy: readonly string[],
): Record<string, string | null> {
  const labels: Record<string, string | null> = {};
  for (const field of groupBy) {
    if (field === "harness") labels[field] = run.harness;
    else if (field === "model") labels[field] = run.model;
    else if (field === "profile") labels[field] = run.profile;
    else if (field === "promptPrefixHash") labels[field] = run.prompt_prefix_hash;
  }
  return labels;
}

function computeWorkerScores(
  db: Database,
  options: {
    readonly since: string | null;
    readonly projectId: string | null;
    readonly groupBy: readonly string[];
    readonly comparePrefix: readonly [string, string] | null;
  },
): ScoreReport {
  const runs = loadRuns(db, options.since, options.projectId);
  const buckets = new Map<string, WorkerBucket>();
  for (const run of runs) {
    if (options.comparePrefix !== null) {
      const hash = run.prompt_prefix_hash;
      if (hash === null || !options.comparePrefix.includes(hash)) continue;
    }
    const labels = workerSliceLabels(run, options.groupBy);
    const key = sliceKey(labels, options.groupBy);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { labels, runs: [run] });
    else bucket.runs.push(run);
  }

  const allWorkIds = [...new Set(runs.map((run) => run.work_id).filter((id) => id !== null))];
  const works = loadWorks(db, allWorkIds);
  const failing = loadWorkIdsWithFailingPressure(db, allWorkIds);

  const ordered = [...buckets.entries()].sort(([left], [right]) => compareText(left, right));
  let slices = ordered.map(([, bucket]) =>
    workerSliceReport(bucket, options.groupBy, works, failing),
  );
  if (options.comparePrefix !== null) {
    const rank = (slice: ScoreSlice): number =>
      options.comparePrefix!.indexOf(slice.labels.promptPrefixHash ?? "");
    slices = slices.sort((left, right) => rank(left) - rank(right));
  }

  return {
    role: "worker",
    generatedAt: nowIso(),
    groupBy: options.groupBy,
    filters: {
      since: options.since,
      projectId: options.projectId,
      comparePrefix: options.comparePrefix,
    },
    slices,
    planCostMedian: null,
  };
}

interface OrchestratorBucket {
  readonly labels: Record<string, string | null>;
  readonly works: OrchestratorWorkRow[];
}

interface OrchestratorWorkFacts {
  readonly failingEvidence: ReadonlySet<string>;
  readonly blocked: ReadonlySet<string>;
  readonly acceptanceChanged: ReadonlySet<string>;
  readonly rejected: ReadonlySet<string>;
  readonly scopeOverride: ReadonlySet<string>;
  readonly leftOpen: ReadonlySet<string>;
  readonly uncachedByWork: ReadonlyMap<string, number>;
}

function loadOrchestratorWorks(
  db: Database,
  since: string | null,
  projectId: string | null,
): readonly OrchestratorWorkRow[] {
  const conditions = ["kind = 'task'"];
  const params: string[] = [];
  if (projectId !== null) {
    conditions.push("project_id = ?");
    params.push(projectId);
  }
  if (since !== null) {
    conditions.push("created_at >= ?");
    params.push(since);
  }
  return db
    .query<OrchestratorWorkRow, string[]>(
      `SELECT work_id, status, resolution, owner, created_by, created_by_model, plan_id
       FROM work_items
       WHERE ${conditions.join(" AND ")}
       ORDER BY work_id`,
    )
    .all(...params);
}

function loadOrchestratorFacts(
  db: Database,
  workIds: readonly string[],
): OrchestratorWorkFacts {
  const failingEvidence = loadWorkIdsWithFailingPressure(db, workIds);
  const blocked = new Set<string>();
  const acceptanceChanged = new Set<string>();
  const rejected = new Set<string>();
  const scopeOverride = new Set<string>();
  const leftOpen = new Set<string>();
  const uncachedByWork = new Map<string, number>();

  const unique = [...new Set(workIds)];
  const batch = 400;
  for (let start = 0; start < unique.length; start += batch) {
    const chunk = unique.slice(start, start + batch);
    const placeholders = chunk.map(() => "?").join(", ");
    const events = db
      .query<WorkEventRow, string[]>(
        `SELECT work_id, kind, from_status, to_status, details FROM events
         WHERE work_id IN (${placeholders})`,
      )
      .all(...chunk);
    for (const event of events) {
      if (event.to_status === "blocked") blocked.add(event.work_id);
      if (event.from_status === "open" && event.to_status !== "open") {
        leftOpen.add(event.work_id);
      }
      if (event.kind === "acceptance_changed") acceptanceChanged.add(event.work_id);
      // 只解析評分真的會讀的 details；其他事件即使壞掉也不影響分數。
      const relevant =
        event.kind === "reviewed" || event.kind === "ruling" || event.kind === "acceptance_changed";
      if (relevant) {
        const details = parseEventDetails(event.work_id, event.details);
        if (event.kind === "reviewed" && details.verdict === "reject") rejected.add(event.work_id);
        const text = rulingText(details);
        if (mentionsToken(text, ACCEPTANCE_CHANGE_KEYWORD)) acceptanceChanged.add(event.work_id);
        if (mentionsToken(text, SCOPE_OVERRIDE_EXEMPTION)) scopeOverride.add(event.work_id);
      }
    }
    const runs = db
      .query<{ work_id: string; uncached: number | null }, string[]>(
        `SELECT work_id, SUM(MAX(input_tokens - cache_read_tokens, 0)) AS uncached
         FROM run_telemetry
         WHERE work_id IN (${placeholders})
         GROUP BY work_id`,
      )
      .all(...chunk);
    for (const row of runs) uncachedByWork.set(row.work_id, row.uncached ?? 0);
  }

  return {
    failingEvidence,
    blocked,
    acceptanceChanged,
    rejected,
    scopeOverride,
    leftOpen,
    uncachedByWork,
  };
}

interface OrchestratorSliceDraft {
  readonly bucket: OrchestratorBucket;
  readonly sampleSize: number;
  readonly delegatedClosedCount: number;
  readonly delegatedFirstPassCount: number;
  readonly leftOpenWorkCount: number;
  readonly specChurnCount: number;
  readonly completedWorkCount: number;
  readonly scopeViolationCount: number;
  readonly planCostRaw: number | null;
  readonly drilldown: readonly string[];
}

function draftOrchestratorSlice(
  bucket: OrchestratorBucket,
  facts: OrchestratorWorkFacts,
): OrchestratorSliceDraft {
  let delegatedClosedCount = 0;
  let delegatedFirstPassCount = 0;
  let leftOpenWorkCount = 0;
  let specChurnCount = 0;
  let completedWorkCount = 0;
  let scopeViolationCount = 0;
  let uncachedTotal = 0;
  let telemetryLinked = false;
  const drilldown = new Set<string>();

  for (const work of bucket.works) {
    const closed = work.status === "done" || work.status === "cancelled";
    const delegated = closed && work.owner !== work.created_by;
    const blocked = facts.blocked.has(work.work_id);
    const acceptanceChanged = facts.acceptanceChanged.has(work.work_id);
    const rejected = facts.rejected.has(work.work_id);
    const scopeOverride = facts.scopeOverride.has(work.work_id);
    const completed = work.status === "done" && work.resolution === "completed";
    const passed = completed && !facts.failingEvidence.has(work.work_id);

    if (completed) completedWorkCount += 1;
    // run_telemetry 有這個工作的列時，uncachedByWork 才會有鍵。
    const uncached = facts.uncachedByWork.get(work.work_id);
    if (uncached !== undefined) telemetryLinked = true;
    uncachedTotal += uncached ?? 0;

    if (delegated) {
      delegatedClosedCount += 1;
      if (passed && !blocked) delegatedFirstPassCount += 1;
    }

    const leftOpen = work.status !== "open" || facts.leftOpen.has(work.work_id);
    if (leftOpen) {
      leftOpenWorkCount += 1;
      if (acceptanceChanged || rejected) specChurnCount += 1;
    }
    if (scopeOverride) scopeViolationCount += 1;

    if (blocked || acceptanceChanged || rejected || scopeOverride) {
      drilldown.add(work.work_id);
    }
  }

  const sortedDrilldown = [...drilldown].sort(compareText);
  return {
    bucket,
    sampleSize: bucket.works.length,
    delegatedClosedCount,
    delegatedFirstPassCount,
    leftOpenWorkCount,
    specChurnCount,
    completedWorkCount,
    scopeViolationCount,
    // 完全沒有關聯遙測時是 null（沒有資料）而不是 0 成本：0 會被當成滿分，
    // 還會把 planCostMedian 拉成 0 汙染其他有遙測的切片。
    planCostRaw:
      completedWorkCount === 0 || !telemetryLinked ? null : uncachedTotal / completedWorkCount,
    drilldown: sortedDrilldown,
  };
}

function orchestratorSliceReport(
  draft: OrchestratorSliceDraft,
  groupBy: readonly string[],
  planCostMedian: number | null,
): ScoreSlice {
  const { sampleSize } = draft;
  const delegatedClosed = draft.delegatedClosedCount;
  const delegatedRate =
    delegatedClosed === 0 ? null : draft.delegatedFirstPassCount / delegatedClosed;
  const specStability =
    draft.leftOpenWorkCount === 0
      ? null
      : 1 - draft.specChurnCount / draft.leftOpenWorkCount;
  const scopeHygiene =
    sampleSize === 0 ? null : 1 - draft.scopeViolationCount / sampleSize;
  const planCostRaw = draft.planCostRaw;
  // planCostRaw 為 null 代表切片沒有任何關聯遙測：不給分、也不參與中位數正規化；
  // 真的有遙測且量到 0 成本（例如 token 全部命中快取）才給滿分。
  const planCostScore =
    planCostRaw === null
      ? null
      : planCostRaw === 0
        ? 100
        : planCostMedian === null
          ? null
          : round1(Math.min(100, Math.max(0, (100 * planCostMedian) / planCostRaw)));

  const delegationComponents: ScoreComponent[] = [
    {
      key: "delegatedFirstPassRate",
      label: "派工一次通過率",
      weight: 100,
      value: delegatedRate,
    },
  ];
  const delegationYield: ScoreDimension = {
    key: "delegationYield",
    label: "Delegation Yield（派工一次通過率）",
    weight: 0.4,
    score: scoreComponents(delegationComponents),
    components: delegationComponents,
  };
  const specComponents: ScoreComponent[] = [
    { key: "specStability", label: "規格穩定度", weight: 100, value: specStability },
  ];
  const specStabilityDimension: ScoreDimension = {
    key: "specStability",
    label: "Spec Stability（規格穩定度）",
    weight: 0.25,
    score: scoreComponents(specComponents),
    components: specComponents,
  };
  const scopeComponents: ScoreComponent[] = [
    { key: "scopeHygiene", label: "範圍衛生", weight: 100, value: scopeHygiene },
  ];
  const scopeHygieneDimension: ScoreDimension = {
    key: "scopeHygiene",
    label: "Scope Hygiene（範圍切分準度）",
    weight: 0.2,
    score: scoreComponents(scopeComponents),
    components: scopeComponents,
  };
  const planComponents: ScoreComponent[] = [
    {
      key: "normalizedPlanCost",
      label: "中位數標準化成本",
      weight: 100,
      value: planCostScore === null ? null : planCostScore / 100,
    },
  ];
  const planCostDimension: ScoreDimension = {
    key: "planCostEfficiency",
    label: "Plan Cost Efficiency（計畫單位成本）",
    weight: 0.15,
    score: planCostScore,
    components: planComponents,
  };
  const dimensions = [
    delegationYield,
    specStabilityDimension,
    scopeHygieneDimension,
    planCostDimension,
  ];

  return {
    key: sliceKey(draft.bucket.labels, groupBy),
    labels: draft.bucket.labels,
    sampleSize,
    lowSample: sampleSize < LOW_SAMPLE_THRESHOLD,
    score: scoreDimensions(dimensions),
    dimensions,
    metrics: {
      linkedWorkCount: null,
      passedWorkCount: null,
      totalUncachedInputTokens: null,
      avgUncachedInputTokensPerPassedWork: null,
      delegatedClosedCount: draft.delegatedClosedCount,
      leftOpenWorkCount: draft.leftOpenWorkCount,
      completedWorkCount: draft.completedWorkCount,
      planCostRaw,
      planCostMedian,
    },
    drilldown: {
      workIds: draft.drilldown.slice(0, 50),
      truncated: draft.drilldown.length > 50,
    },
  };
}

function orchestratorSliceLabels(
  work: OrchestratorWorkRow,
  groupBy: readonly string[],
): Record<string, string | null> {
  const labels: Record<string, string | null> = {};
  for (const field of groupBy) {
    if (field === "createdBy") labels[field] = work.created_by;
    else if (field === "createdByModel") labels[field] = work.created_by_model;
    else if (field === "planId") labels[field] = work.plan_id;
  }
  return labels;
}

function computeOrchestratorScores(
  db: Database,
  options: {
    readonly since: string | null;
    readonly projectId: string | null;
    readonly groupBy: readonly string[];
  },
): ScoreReport {
  const works = loadOrchestratorWorks(db, options.since, options.projectId);
  const facts = loadOrchestratorFacts(
    db,
    works.map((work) => work.work_id),
  );

  const buckets = new Map<string, OrchestratorBucket>();
  for (const work of works) {
    const labels = orchestratorSliceLabels(work, options.groupBy);
    const key = sliceKey(labels, options.groupBy);
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, { labels, works: [work] });
    else bucket.works.push(work);
  }

  const ordered = [...buckets.entries()].sort(([left], [right]) => compareText(left, right));
  const drafts = ordered.map(([, bucket]) => draftOrchestratorSlice(bucket, facts));
  const planCostMedian = median(
    drafts
      .map((draft) => draft.planCostRaw)
      .filter((value): value is number => value !== null),
  );

  return {
    role: "orchestrator",
    generatedAt: nowIso(),
    groupBy: options.groupBy,
    filters: {
      since: options.since,
      projectId: options.projectId,
      comparePrefix: null,
    },
    slices: drafts.map((draft) =>
      orchestratorSliceReport(draft, options.groupBy, planCostMedian),
    ),
    planCostMedian,
  };
}

/**
 * 計算指定視角的完整評分報告。
 *
 * 純函式：同一個資料庫狀態與同一組參數永遠得到同一個結果，
 * 除了 `generatedAt` 之外不摻入時鐘、亂數或模型判斷。
 */
export function computeScores(db: Database, options: ComputeScoresOptions): ScoreReport {
  const role = options.role;
  if (role !== "worker" && role !== "orchestrator") {
    throw new SmileworkError(
      ERROR_CODES.validation,
      `未知的評分視角：${String(role)}`,
      "role 只接受 worker 或 orchestrator。",
      { role },
    );
  }

  const comparePrefix = normalizeComparePrefix(role, options.comparePrefix ?? null);
  const groupBy = normalizeGroupBy(role, options.groupBy ?? null, comparePrefix);
  const since = normalizeSince(options.since ?? null);
  const projectId =
    options.projectId === null || options.projectId === undefined
      ? null
      : options.projectId.trim() === ""
        ? null
        : options.projectId.trim();

  if (role === "worker") {
    return computeWorkerScores(db, { since, projectId, groupBy, comparePrefix });
  }
  return computeOrchestratorScores(db, { since, projectId, groupBy });
}
