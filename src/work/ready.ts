import type { Database } from "bun:sqlite";
import { globMatchesPath } from "../knowledge/relevant.ts";
import { nowIso } from "../shared/time.ts";
import type { WorkView } from "./crud.ts";
import { leaseExpired, loadWorkViews } from "./crud.ts";

export interface ScopeConflict {
  workId: string;
  title: string;
  owner: string;
  /** 候選工作中與該進行中工作重疊的 scopePaths（候選側）。 */
  overlappingPaths: string[];
}

export interface ReadyWorkView extends WorkView {
  /** 與同專案進行中工作 scopePaths 的交集；沒有衝突時為空陣列。 */
  scopeConflicts: ScopeConflict[];
}

/** 租約已過期的進行中工作；派遣端可帶 takeover 接手，不必再等待。 */
export interface ExpiredLease {
  workId: string;
  title: string;
  owner: string;
  workerSessionId: string | null;
  leaseExpiresAt: string;
  scopePaths: string[];
}

export interface ListReadyWorksInput {
  parentId?: string;
  limit: number;
  /** true 時只回傳不與進行中工作範圍衝突的候選。 */
  excludeConflicting?: boolean;
  /** true 時在同一批候選之間也不再挑選彼此範圍重疊的項目。 */
  disjointBatch?: boolean;
}

export interface ListReadyWorksResult {
  items: ReadyWorkView[];
  /** 因範圍衝突而被過濾掉的數量；未啟用過濾時為 0。 */
  excludedConflicts: number;
  /** 同專案中租約已過期的進行中工作。 */
  expiredLeases: ExpiredLease[];
}

interface InProgressScope {
  work: WorkView;
  scopePaths: string[];
}

function pathsOverlap(left: string, right: string): boolean {
  return globMatchesPath(left, right) || globMatchesPath(right, left);
}

/** 同專案進行中且填了 scopePaths 的工作；範圍為空的進行中工作不阻擋任何人。 */
function loadInProgressScopes(db: Database, projectId: string): InProgressScope[] {
  const rows = db
    .query<{ work_id: string }, [string]>(
      `SELECT work_id FROM work_items
       WHERE project_id = ? AND status = 'in_progress'
       ORDER BY created_at, work_id`,
    )
    .all(projectId);
  return loadWorkViews(
    db,
    rows.map((row) => row.work_id),
  )
    .filter((work) => work.scopePaths.length > 0)
    .map((work) => ({ work, scopePaths: work.scopePaths }));
}

/** 租約已過期的進行中工作不算佔用，交由 takeover 處理。 */
function loadExpiredLeases(db: Database, projectId: string, now: string): ExpiredLease[] {
  const rows = db
    .query<{ work_id: string }, [string]>(
      `SELECT work_id FROM work_items
       WHERE project_id = ? AND status = 'in_progress' AND lease_expires_at IS NOT NULL
       ORDER BY created_at, work_id`,
    )
    .all(projectId);
  const expired: ExpiredLease[] = [];
  for (const work of loadWorkViews(
    db,
    rows.map((row) => row.work_id),
  )) {
    const leaseExpiresAt = work.leaseExpiresAt;
    if (leaseExpiresAt === null || !leaseExpired(leaseExpiresAt, now)) continue;
    expired.push({
      workId: work.id,
      title: work.title,
      owner: work.owner,
      workerSessionId: work.workerSessionId,
      leaseExpiresAt,
      scopePaths: work.scopePaths,
    });
  }
  return expired;
}

function findScopeConflicts(
  candidate: WorkView,
  running: readonly InProgressScope[],
): ScopeConflict[] {
  if (candidate.scopePaths.length === 0) return [];
  const conflicts: ScopeConflict[] = [];
  for (const other of running) {
    const overlapping = [
      ...new Set(
        candidate.scopePaths.filter((candidatePath) =>
          other.scopePaths.some((runningPath) => pathsOverlap(candidatePath, runningPath)),
        ),
      ),
    ];
    if (overlapping.length === 0) continue;
    conflicts.push({
      workId: other.work.id,
      title: other.work.title,
      owner: other.work.owner,
      overlappingPaths: overlapping,
    });
  }
  return conflicts;
}

function overlapsChosen(candidate: WorkView, chosen: readonly WorkView[]): boolean {
  return chosen.some((picked) =>
    candidate.scopePaths.some((candidatePath) =>
      picked.scopePaths.some((pickedPath) => pathsOverlap(candidatePath, pickedPath)),
    ),
  );
}

/**
 * 可開始的工作是狀態 open、而且所有依賴都已 done 的項目。
 * 依賴被取消時仍然阻擋，因為取消不代表完成。
 * 每個候選會附上與同專案進行中工作 scopePaths 的交集，供派遣端避開併發衝突。
 */
export function listReadyWorks(
  db: Database,
  projectId: string,
  input: ListReadyWorksInput,
): ListReadyWorksResult {
  const clauses: string[] = ["w.project_id = ?", "w.status = 'open'"];
  const params: Array<string | number> = [projectId];

  if (input.parentId !== undefined) {
    clauses.push("w.plan_id = ?");
    params.push(input.parentId);
  }

  clauses.push(
    `NOT EXISTS (
       SELECT 1
       FROM work_dependencies d
       JOIN work_items dependency ON dependency.work_id = d.depends_on_work_id
       WHERE d.work_id = w.work_id AND dependency.status <> 'done'
     )`,
  );
  const where = clauses.join(" AND ");
  const excludeConflicting = input.excludeConflicting === true;
  const disjointBatch = input.disjointBatch === true;
  // 需要過濾時先取回全部候選，過濾後再套用 limit，避免衝突項目吃掉名額。
  const limitClause = excludeConflicting || disjointBatch ? "LIMIT -1" : "LIMIT ?";
  if (!excludeConflicting && !disjointBatch) params.push(input.limit);

  const rows = db
    .query<{ work_id: string }, Array<string | number>>(
      `SELECT w.work_id FROM work_items w
       WHERE ${where}
       ORDER BY w.created_at ASC, w.work_id ASC
       ${limitClause}`,
    )
    .all(...params);

  const candidates = loadWorkViews(
    db,
    rows.map((row) => row.work_id),
  );
  const now = nowIso();
  const running = loadInProgressScopes(db, projectId).filter(
    (scope) => !leaseExpired(scope.work.leaseExpiresAt, now),
  );
  const items = candidates.map((work) => ({
    ...work,
    scopeConflicts: findScopeConflicts(work, running),
  }));

  const kept = excludeConflicting
    ? items.filter((item) => item.scopeConflicts.length === 0)
    : items;

  const selected: ReadyWorkView[] = [];
  let batchExcluded = 0;
  if (disjointBatch) {
    for (const item of kept) {
      // 空 scopePaths 無法證明不衝突，排除在批次外。
      if (item.scopePaths.length === 0) {
        batchExcluded += 1;
        continue;
      }
      if (item.scopeConflicts.length > 0 || overlapsChosen(item, selected)) {
        batchExcluded += 1;
        continue;
      }
      selected.push(item);
    }
    selected.splice(input.limit);
  } else {
    selected.push(...kept.slice(0, input.limit));
  }

  return {
    items: selected,
    excludedConflicts: disjointBatch
      ? batchExcluded
      : excludeConflicting
        ? items.length - kept.length
        : 0,
    expiredLeases: loadExpiredLeases(db, projectId, now),
  };
}
