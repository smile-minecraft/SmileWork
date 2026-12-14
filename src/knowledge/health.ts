/**
 * 知識健康統計：只讀取既有的 usage_events、events 與 signals，計算命中次數、
 * 過時候選與低效規則候選，不退役、不改寫任何知識。
 *
 * 過時：超過門檻天數沒有命中（沒有命中時從建立時間起算）。
 * 低效：brief_hit 把知識帶進某個工作之後，該工作仍出現 reject／concerns 審查結論，
 *       或在命中之後新增了 signal_note。兩者都只是候選，交由整理流程決定。
 */

import type { Database } from "bun:sqlite";
import type { Actor } from "../domain/actor.ts";
import type { KnowledgeLayer, KnowledgeType } from "../domain/knowledge.ts";
import { parseStoredObject } from "../shared/stored-json.ts";
import type { RelevantKnowledge } from "./relevant.ts";
import { recordKnowledgeUsage } from "./store.ts";

/** 預設超過幾天沒有命中就視為過時。 */
export const DEFAULT_STALE_AFTER_DAYS = 30;
/** 每類候選清單的預設筆數上限。 */
export const DEFAULT_CANDIDATE_LIMIT = 5;
/** 單一低效候選最多列出幾個相關工作。 */
export const MAX_CANDIDATE_WORK_IDS = 5;

const MS_PER_DAY = 86_400_000;
/** SQLite 參數數量上限保守值，批次查詢時切塊。 */
const SQL_PARAM_CHUNK = 200;

export type KnowledgeHealthScope = "project" | "global" | "all";

export interface KnowledgeHealthOptions {
  /** 只看專案層、全域層或專案可見的兩層；預設 all。 */
  scope?: KnowledgeHealthScope;
  /** 幾天沒有命中視為過時；預設 30。 */
  staleAfterDays?: number;
  /** 每類候選清單的筆數上限；預設 5。 */
  limit?: number;
  /** 參考時間；測試可覆寫。 */
  now?: Date;
}

export interface KnowledgeUsageSummary {
  knowledgeId: string;
  layer: KnowledgeLayer;
  type: KnowledgeType;
  title: string;
  /** 包含 read、brief_hit 等所有命中事件。 */
  hitCount: number;
  lastHitAt: string | null;
}

export interface StaleKnowledgeCandidate extends KnowledgeUsageSummary {
  /** 距離最後一次活動（命中或建立）的天數。 */
  ageDays: number;
  /** 最後一次活動時間：有命中用最後命中時間，否則用建立時間。 */
  lastActivityAt: string;
}

export interface IneffectiveKnowledgeCandidate extends KnowledgeUsageSummary {
  /** 觸發低效訊號的工作數。 */
  triggerCount: number;
  /** 相關工作 ID，最多 MAX_CANDIDATE_WORK_IDS 個。 */
  workIds: string[];
  reviewRejects: number;
  reviewConcerns: number;
  signalNotes: number;
  /** 給人看的原因摘要。 */
  reason: string;
}

export interface KnowledgeHealthReport {
  projectId: string | null;
  scope: KnowledgeHealthScope;
  staleAfterDays: number;
  activeCount: number;
  /** 專案可見範圍內每條 active 知識的命中統計。 */
  usage: KnowledgeUsageSummary[];
  staleCount: number;
  staleCandidates: StaleKnowledgeCandidate[];
  ineffectiveCount: number;
  ineffectiveCandidates: IneffectiveKnowledgeCandidate[];
}

interface EntryRow {
  knowledge_id: string;
  layer: string;
  project_id: string | null;
  type: string;
  title: string;
  created_at: string;
}

interface UsageAggregateRow {
  knowledge_id: string;
  layer: string;
  project_id: string | null;
  hit_count: number;
  last_hit_at: string;
}

interface BriefHitRow {
  usage_id: string;
  knowledge_id: string;
  layer: string;
  details: string | null;
  created_at: string;
}

interface ReviewedRow {
  event_id: string;
  work_id: string;
  details: string | null;
  created_at: string;
}

interface SignalRow {
  work_id: string;
  created_at: string;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function entryKey(layer: string, knowledgeId: string): string {
  return `${layer}:${knowledgeId}`;
}

function toSummary(entry: EntryRow, hitCount: number, lastHitAt: string | null): KnowledgeUsageSummary {
  return {
    knowledgeId: entry.knowledge_id,
    layer: entry.layer as KnowledgeLayer,
    type: entry.type as KnowledgeType,
    title: entry.title,
    hitCount,
    lastHitAt,
  };
}

function loadEntries(
  db: Database,
  projectId: string | null,
  scope: KnowledgeHealthScope,
): EntryRow[] {
  const columns = "knowledge_id, layer, project_id, type, title, created_at";
  if (scope === "global" || projectId === null) {
    if (scope === "project") return [];
    return db
      .query<EntryRow, []>(
        `SELECT ${columns} FROM knowledge_entries
         WHERE status = 'active' AND layer = 'global'
         ORDER BY knowledge_id`,
      )
      .all();
  }
  if (scope === "project") {
    return db
      .query<EntryRow, [string]>(
        `SELECT ${columns} FROM knowledge_entries
         WHERE status = 'active' AND layer = 'project' AND project_id = ?
         ORDER BY knowledge_id`,
      )
      .all(projectId);
  }
  return db
    .query<EntryRow, [string]>(
      `SELECT ${columns} FROM knowledge_entries
       WHERE status = 'active'
         AND (layer = 'global' OR (layer = 'project' AND project_id = ?))
       ORDER BY layer DESC, knowledge_id`,
    )
    .all(projectId);
}

/** 只有這兩種 action 算命中；retire／promote 等維護事件不算。 */
const HIT_ACTIONS = ["read", "brief_hit"] as const;

/**
 * 命中事件的專案範圍。專案情境下：專案層只看同一專案，全域層接受舊的
 * null 專案讀取與這個專案自己的 brief_hit，避免把其他專案的命中算進來。
 * 沒有專案情境（projectId === null）時，全域層的命中全部計入；這裡不能
 * 綁 null 去比 `project_id = NULL`，那個條件永遠不成立。
 */
function usageScopeFilter(projectId: string | null): {
  sql: string;
  params: string[];
} {
  if (projectId === null) {
    return { sql: "(layer = 'global')", params: [] };
  }
  return {
    sql: "((layer = 'project' AND project_id = ?) OR (layer = 'global' AND (project_id IS NULL OR project_id = ?)))",
    params: [projectId, projectId],
  };
}

function loadUsageRows(
  db: Database,
  projectId: string | null,
  knowledgeIds: readonly string[],
): UsageAggregateRow[] {
  const rows: UsageAggregateRow[] = [];
  const scope = usageScopeFilter(projectId);
  for (let start = 0; start < knowledgeIds.length; start += SQL_PARAM_CHUNK) {
    const chunk = knowledgeIds.slice(start, start + SQL_PARAM_CHUNK);
    rows.push(
      ...db
        .query<UsageAggregateRow, string[]>(
          `SELECT knowledge_id, layer, project_id,
                  COUNT(*) AS hit_count, MAX(created_at) AS last_hit_at
           FROM usage_events
           WHERE knowledge_id IN (${placeholders(chunk.length)})
             AND action IN (${placeholders(HIT_ACTIONS.length)})
             AND ${scope.sql}
           GROUP BY knowledge_id, layer, project_id`,
        )
        .all(...chunk, ...HIT_ACTIONS, ...scope.params),
    );
  }
  return rows;
}

function usageFor(
  rows: readonly UsageAggregateRow[],
  entry: EntryRow,
  projectId: string | null,
): { hitCount: number; lastHitAt: string | null } {
  let hitCount = 0;
  let lastHitAt: string | null = null;
  for (const row of rows) {
    if (row.knowledge_id !== entry.knowledge_id || row.layer !== entry.layer) continue;
    if (entry.layer === "project" && row.project_id !== projectId) continue;
    hitCount += row.hit_count;
    if (lastHitAt === null || row.last_hit_at > lastHitAt) lastHitAt = row.last_hit_at;
  }
  return { hitCount, lastHitAt };
}

function loadBriefHitRows(
  db: Database,
  projectId: string | null,
  knowledgeIds: readonly string[],
): BriefHitRow[] {
  const rows: BriefHitRow[] = [];
  const scope = usageScopeFilter(projectId);
  for (let start = 0; start < knowledgeIds.length; start += SQL_PARAM_CHUNK) {
    const chunk = knowledgeIds.slice(start, start + SQL_PARAM_CHUNK);
    rows.push(
      ...db
        .query<BriefHitRow, string[]>(
          `SELECT usage_id, knowledge_id, layer, details, created_at
           FROM usage_events
           WHERE action = 'brief_hit'
             AND knowledge_id IN (${placeholders(chunk.length)})
             AND ${scope.sql}
           ORDER BY created_at, rowid`,
        )
        .all(...chunk, ...scope.params),
    );
  }
  return rows;
}

function loadReviewedRows(db: Database, workIds: readonly string[]): ReviewedRow[] {
  const rows: ReviewedRow[] = [];
  for (let start = 0; start < workIds.length; start += SQL_PARAM_CHUNK) {
    const chunk = workIds.slice(start, start + SQL_PARAM_CHUNK);
    rows.push(
      ...db
        .query<ReviewedRow, string[]>(
          `SELECT event_id, work_id, details, created_at
           FROM events
           WHERE kind = 'reviewed' AND work_id IN (${placeholders(chunk.length)})
           ORDER BY created_at, sequence`,
        )
        .all(...chunk),
    );
  }
  return rows;
}

function loadSignalRows(db: Database, workIds: readonly string[]): SignalRow[] {
  const rows: SignalRow[] = [];
  for (let start = 0; start < workIds.length; start += SQL_PARAM_CHUNK) {
    const chunk = workIds.slice(start, start + SQL_PARAM_CHUNK);
    rows.push(
      ...db
        .query<SignalRow, string[]>(
          `SELECT work_id, created_at
           FROM signals
           WHERE work_id IN (${placeholders(chunk.length)})
           ORDER BY created_at`,
        )
        .all(...chunk),
    );
  }
  return rows;
}

function groupByWork<TRow extends { work_id: string }>(
  rows: readonly TRow[],
): Map<string, TRow[]> {
  const grouped = new Map<string, TRow[]>();
  for (const row of rows) {
    const list = grouped.get(row.work_id) ?? [];
    list.push(row);
    grouped.set(row.work_id, list);
  }
  return grouped;
}

function staleCandidates(
  entries: readonly EntryRow[],
  usage: ReadonlyMap<string, KnowledgeUsageSummary>,
  staleAfterDays: number,
  nowMs: number,
): StaleKnowledgeCandidate[] {
  const thresholdMs = staleAfterDays * MS_PER_DAY;
  const candidates: StaleKnowledgeCandidate[] = [];
  for (const entry of entries) {
    const summary = usage.get(entryKey(entry.layer, entry.knowledge_id));
    if (!summary) continue;
    const lastActivityAt = summary.lastHitAt ?? entry.created_at;
    const idleMs = nowMs - Date.parse(lastActivityAt);
    if (!(idleMs > thresholdMs)) continue;
    candidates.push({
      ...summary,
      lastActivityAt,
      ageDays: Math.floor(idleMs / MS_PER_DAY),
    });
  }
  return candidates.sort(
    (left, right) =>
      right.ageDays - left.ageDays || left.knowledgeId.localeCompare(right.knowledgeId),
  );
}

function ineffectiveCandidates(
  db: Database,
  entries: readonly EntryRow[],
  usage: ReadonlyMap<string, KnowledgeUsageSummary>,
  projectId: string | null,
): IneffectiveKnowledgeCandidate[] {
  const knowledgeIds = [...new Set(entries.map((entry) => entry.knowledge_id))];
  if (knowledgeIds.length === 0) return [];

  const entriesByKey = new Map(
    entries.map((entry) => [entryKey(entry.layer, entry.knowledge_id), entry]),
  );
  /** 每條知識對每個工作只保留最早一次命中，代表知識首次被帶進那個工作。 */
  const hitsByEntry = new Map<string, Map<string, string>>();
  for (const row of loadBriefHitRows(db, projectId, knowledgeIds)) {
    const key = entryKey(row.layer, row.knowledge_id);
    if (!entriesByKey.has(key)) continue;
    const details = parseStoredObject(row.details, {
      entity: "使用事件",
      id: row.usage_id,
      field: "details",
    });
    const workId = details?.workId;
    if (typeof workId !== "string" || workId.trim() === "") continue;
    const works = hitsByEntry.get(key) ?? new Map<string, string>();
    const previous = works.get(workId);
    if (previous === undefined || row.created_at < previous) works.set(workId, row.created_at);
    hitsByEntry.set(key, works);
  }
  if (hitsByEntry.size === 0) return [];

  const workIds = new Set<string>();
  for (const works of hitsByEntry.values()) {
    for (const workId of works.keys()) workIds.add(workId);
  }
  const reviewsByWork = groupByWork(loadReviewedRows(db, [...workIds]));
  const signalsByWork = groupByWork(loadSignalRows(db, [...workIds]));

  const candidates: IneffectiveKnowledgeCandidate[] = [];
  for (const [key, works] of hitsByEntry) {
    const summary = usage.get(key);
    if (!summary) continue;
    let reviewRejects = 0;
    let reviewConcerns = 0;
    let signalNotes = 0;
    const triggeringWorks = new Set<string>();
    for (const [workId, firstHitAt] of works) {
      let triggered = false;
      for (const review of reviewsByWork.get(workId) ?? []) {
        if (review.created_at <= firstHitAt) continue;
        const details = parseStoredObject(review.details, {
          entity: "事件",
          id: review.event_id,
          field: "details",
        });
        const verdict = details?.verdict;
        if (verdict === "reject") {
          reviewRejects += 1;
          triggered = true;
        } else if (verdict === "concerns") {
          reviewConcerns += 1;
          triggered = true;
        }
      }
      for (const signal of signalsByWork.get(workId) ?? []) {
        if (signal.created_at <= firstHitAt) continue;
        signalNotes += 1;
        triggered = true;
      }
      if (triggered) triggeringWorks.add(workId);
    }
    if (triggeringWorks.size === 0) continue;
    const workIdList = [...triggeringWorks].sort();
    const reasons: string[] = [];
    if (reviewRejects > 0) reasons.push(`審查 reject ${reviewRejects} 次`);
    if (reviewConcerns > 0) reasons.push(`審查 concerns ${reviewConcerns} 次`);
    if (signalNotes > 0) reasons.push(`新增 signal_note ${signalNotes} 筆`);
    candidates.push({
      ...summary,
      triggerCount: workIdList.length,
      workIds: workIdList.slice(0, MAX_CANDIDATE_WORK_IDS),
      reviewRejects,
      reviewConcerns,
      signalNotes,
      reason: reasons.join("、"),
    });
  }

  return candidates.sort(
    (left, right) =>
      right.triggerCount - left.triggerCount ||
      right.reviewRejects +
        right.reviewConcerns +
        right.signalNotes -
        (left.reviewRejects + left.reviewConcerns + left.signalNotes) ||
      left.knowledgeId.localeCompare(right.knowledgeId),
  );
}

/** 由既有事件計算知識健康統計；純讀取，不寫入任何資料。 */
export function computeKnowledgeHealth(
  db: Database,
  projectId: string | null,
  options: KnowledgeHealthOptions = {},
): KnowledgeHealthReport {
  const scope = options.scope ?? "all";
  const staleAfterDays = Math.max(
    0,
    Math.trunc(options.staleAfterDays ?? DEFAULT_STALE_AFTER_DAYS),
  );
  const limit = Math.max(0, Math.trunc(options.limit ?? DEFAULT_CANDIDATE_LIMIT));
  const nowMs = (options.now ?? new Date()).getTime();

  const entries = loadEntries(db, projectId, scope);
  const knowledgeIds = [...new Set(entries.map((entry) => entry.knowledge_id))];
  const usageRows = loadUsageRows(db, projectId, knowledgeIds);
  const usageById = new Map<string, KnowledgeUsageSummary>();
  for (const entry of entries) {
    const { hitCount, lastHitAt } = usageFor(usageRows, entry, projectId);
    usageById.set(entryKey(entry.layer, entry.knowledge_id), toSummary(entry, hitCount, lastHitAt));
  }

  const stale = staleCandidates(entries, usageById, staleAfterDays, nowMs);
  const ineffective = ineffectiveCandidates(
    db,
    entries,
    usageById,
    projectId,
  );

  return {
    projectId,
    scope,
    staleAfterDays,
    activeCount: entries.length,
    usage: [...usageById.values()],
    staleCount: stale.length,
    staleCandidates: stale.slice(0, limit),
    ineffectiveCount: ineffective.length,
    ineffectiveCandidates: ineffective.slice(0, limit),
  };
}

export interface RecordBriefHitsInput {
  projectId: string;
  workId: string;
  actor: Actor;
  knowledge: readonly RelevantKnowledge[];
}

/**
 * work_get 帶出相關知識時記錄 brief_hit。
 * 命中追蹤只是輔助資訊：任何寫入失敗（例如唯讀資料庫）都吸收，不影響原本的唯讀流程。
 */
export function recordBriefHits(db: Database, input: RecordBriefHitsInput): number {
  let recorded = 0;
  for (const entry of input.knowledge) {
    try {
      recordKnowledgeUsage(db, {
        knowledgeId: entry.knowledgeId,
        projectId: input.projectId,
        layer: entry.layer,
        action: "brief_hit",
        actor: input.actor.name,
        actorModel: input.actor.model,
        details: { workId: input.workId, knowledgeType: entry.type },
      });
      recorded += 1;
    } catch {
      // 唯讀資料庫或寫入失敗時只跳過追蹤，work_get 必須維持原本的行為。
    }
  }
  return recorded;
}
