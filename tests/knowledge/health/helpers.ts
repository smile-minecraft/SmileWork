import type { Database } from "bun:sqlite";
import { openDatabase } from "../../../src/db/index.ts";
import type {
  KnowledgeEntry,
  KnowledgeLayer,
  KnowledgeType,
} from "../../../src/domain/knowledge.ts";
import {
  computeKnowledgeHealth,
  type KnowledgeHealthOptions,
  type KnowledgeHealthReport,
} from "../../../src/knowledge/health.ts";
import { createKnowledgeEntry } from "../../../src/knowledge/store.ts";
import { registerProject } from "../../../src/project/registry.ts";
import { newId } from "../../../src/shared/hash.ts";
import type { KnowledgeFixture } from "../read/helpers.ts";

/** 開啟測試資料庫並確保專案已登記；結束後關閉。 */
export function withHealthDatabase<T>(
  fixture: KnowledgeFixture,
  run: (db: Database) => T,
): T {
  const db = openDatabase({ home: fixture.home });
  try {
    registerProject(db, fixture.project);
    return run(db);
  } finally {
    db.close();
  }
}

/** 以測試專案為範圍計算知識健康統計。 */
export function healthOf(
  fixture: KnowledgeFixture,
  options: KnowledgeHealthOptions = {},
): KnowledgeHealthReport {
  return withHealthDatabase(fixture, (db) =>
    computeKnowledgeHealth(db, fixture.project.projectId, options),
  );
}

export interface SeedScopedKnowledgeInput {
  knowledgeId: string;
  type?: KnowledgeType;
  layer?: KnowledgeLayer;
  title?: string;
  description?: string;
  scopePaths?: readonly string[];
  status?: "active" | "retired";
}

/** 透過儲存層建立帶 scopePaths 的知識，模擬其他工具寫入後的資料。 */
export function seedScopedKnowledge(
  fixture: KnowledgeFixture,
  input: SeedScopedKnowledgeInput,
): KnowledgeEntry {
  return withHealthDatabase(fixture, (db) => {
    const layer = input.layer ?? "project";
    const title = input.title ?? input.knowledgeId;
    return createKnowledgeEntry(
      db,
      {
        knowledgeId: input.knowledgeId,
        layer,
        projectId: layer === "project" ? fixture.project.projectId : null,
        kind: "memory",
        type: input.type ?? "decision",
        title,
        description: input.description ?? "",
        scopePaths: input.scopePaths ?? ["src/**"],
        status: input.status,
        content: `# ${title}\n\n測試內容。\n`,
        actor: "build",
        actorModel: "test-model",
      },
      { env: fixture.env },
    );
  });
}

/** 把知識的建立時間往回調，模擬久未命中的舊條目。 */
export function setKnowledgeCreatedAt(
  fixture: KnowledgeFixture,
  knowledgeId: string,
  createdAt: string,
): void {
  withHealthDatabase(fixture, (db) => {
    const result = db
      .query("UPDATE knowledge_entries SET created_at = ? WHERE knowledge_id = ?")
      .run(createdAt, knowledgeId);
    if (result.changes !== 1) throw new Error(`找不到知識項目：${knowledgeId}`);
  });
}

export interface UsageEventInput {
  knowledgeId: string;
  layer?: KnowledgeLayer;
  /** 省略時沿用測試專案；global 知識的舊讀取事件是 null。 */
  projectId?: string | null;
  action?: string;
  details?: Record<string, unknown>;
  /** 直接寫入原始 details 字串，用來模擬損壞資料。 */
  rawDetails?: string;
  createdAt: string;
  actor?: string;
}

/** 直接插入 usage_events，讓測試精確控制命中時間。 */
export function insertUsageEvent(fixture: KnowledgeFixture, input: UsageEventInput): string {
  const usageId = newId("usage");
  const details =
    input.rawDetails ?? (input.details === undefined ? null : JSON.stringify(input.details));
  withHealthDatabase(fixture, (db) => {
    db.query(
      `INSERT INTO usage_events (
         usage_id, project_id, layer, knowledge_id, version, action, actor,
         actor_model, query, details, created_at
       ) VALUES (?, ?, ?, ?, NULL, ?, ?, 'test-model', NULL, ?, ?)`,
    ).run(
      usageId,
      input.projectId === undefined ? fixture.project.projectId : input.projectId,
      input.layer ?? "project",
      input.knowledgeId,
      input.action ?? "read",
      input.actor ?? "build",
      details,
      input.createdAt,
    );
  });
  return usageId;
}

export interface ReviewedEventInput {
  workId: string;
  verdict: "approve" | "reject" | "concerns";
  createdAt: string;
  detailsJson?: string;
}

/** 直接插入 review 事件，模擬審查結論的歷史。 */
export function insertReviewedEvent(
  fixture: KnowledgeFixture,
  input: ReviewedEventInput,
): void {
  withHealthDatabase(fixture, (db) => {
    const next = db
      .query<{ next: number }, [string]>(
        "SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM events WHERE project_id = ?",
      )
      .get(fixture.project.projectId);
    db.query(
      `INSERT INTO events (
         event_id, project_id, sequence, kind, actor, actor_model, work_id,
         from_status, to_status, resolution, summary, details, created_at
       ) VALUES (?, ?, ?, 'reviewed', 'reviewer', 'review-model', ?, NULL, NULL, NULL, ?, ?, ?)`,
    ).run(
      newId("event"),
      fixture.project.projectId,
      next?.next ?? 1,
      input.workId,
      `審查結論：${input.verdict}`,
      input.detailsJson ??
        JSON.stringify({ verdict: input.verdict, reviewer: "reviewer" }),
      input.createdAt,
    );
  });
}

export interface SignalInput {
  workId: string;
  kind?: string;
  createdAt: string;
  status?: string;
}

/** 直接插入 signals，模擬工作後續新增的訊號。 */
export function insertSignal(fixture: KnowledgeFixture, input: SignalInput): void {
  withHealthDatabase(fixture, (db) => {
    db.query(
      `INSERT INTO signals (
         signal_id, project_id, scope, kind, content, status, work_id,
         refs, result_refs, reason, actor, actor_model, created_at, updated_at, updated_by
       ) VALUES (?, ?, 'project', ?, '測試訊號', ?, ?, '[]', '[]', NULL, 'build', 'test-model', ?, ?, NULL)`,
    ).run(
      newId("sig"),
      fixture.project.projectId,
      input.kind ?? "lesson",
      input.status ?? "open",
      input.workId,
      input.createdAt,
      input.createdAt,
    );
  });
}
