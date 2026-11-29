import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { runTool } from "../../../src/mcp/result.ts";
import { tool as workCreate } from "../../../src/tools/work/create.ts";
import { tool as workGet } from "../../../src/tools/work/get.ts";
import { callTool, dataOf, type KnowledgeFixture, withKnowledgeFixture } from "../read/helpers.ts";
import { seedScopedKnowledge, withHealthDatabase } from "./helpers.ts";

interface UsageRow {
  usage_id: string;
  project_id: string | null;
  layer: string | null;
  knowledge_id: string | null;
  action: string;
  actor: string;
  actor_model: string | null;
  details: string | null;
  created_at: string;
}

function usageRows(fixture: KnowledgeFixture, knowledgeId?: string): UsageRow[] {
  return withHealthDatabase(fixture, (db) => {
    const sql =
      knowledgeId === undefined
        ? "SELECT * FROM usage_events ORDER BY created_at, rowid"
        : "SELECT * FROM usage_events WHERE knowledge_id = ? ORDER BY created_at, rowid";
    return knowledgeId === undefined
      ? db.query<UsageRow, []>(sql).all()
      : db.query<UsageRow, [string]>(sql).all(knowledgeId);
  });
}

interface WorkData {
  work: { id: string };
}

function relatedKnowledgeOf(payload: Record<string, unknown>): unknown[] {
  const related = payload.relatedKnowledge;
  return Array.isArray(related) ? related : [];
}

describe("work_get 帶出相關知識時記錄 brief_hit", () => {
  test("full 與 brief 格式都會寫入命中事件，details 帶 workId 與知識類型", async () => {
    await withKnowledgeFixture(async (fixture) => {
      const entry = seedScopedKnowledge(fixture, {
        knowledgeId: "brief-hit-decision",
        type: "decision",
        description: "工作範圍的決策",
        scopePaths: ["src/work/**"],
      });
      const work = dataOf<WorkData>(
        await callTool(
          workCreate,
          { title: "命中追蹤", scopePaths: ["src/work/crud.ts"], risk: "low" },
          fixture,
        ),
      ).work;

      dataOf<Record<string, unknown>>(
        await callTool(workGet, { id: work.id, format: "full" }, fixture),
      );
      const brief = dataOf<Record<string, unknown>>(
        await callTool(workGet, { id: work.id, format: "brief" }, fixture),
      );
      expect(brief.brief).toContain("brief-hit-decision");

      const rows = usageRows(fixture, "brief-hit-decision");
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.action).toBe("brief_hit");
        expect(row.project_id).toBe(fixture.project.projectId);
        expect(row.layer).toBe("project");
        expect(row.knowledge_id).toBe("brief-hit-decision");
        expect(row.actor).toBe("build");
        expect(row.actor_model).toBe("test-model");
        expect(row.details).not.toBeNull();
        expect(JSON.parse(row.details as string)).toEqual({
          workId: work.id,
          knowledgeType: "decision",
        });
      }
      expect(entry.status).toBe("active");
    });
  });

  test("多條相關知識各寫一筆命中事件", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, {
        knowledgeId: "brief-hit-alpha",
        type: "decision",
        scopePaths: ["src/**"],
      });
      seedScopedKnowledge(fixture, {
        knowledgeId: "brief-hit-beta",
        type: "pitfall",
        scopePaths: ["src/work/**"],
      });
      const work = dataOf<WorkData>(
        await callTool(workCreate, { title: "多筆命中", scopePaths: ["src/work/crud.ts"] }, fixture),
      ).work;

      dataOf<Record<string, unknown>>(
        await callTool(workGet, { id: work.id, format: "full" }, fixture),
      );

      const rows = usageRows(fixture);
      expect(rows).toHaveLength(2);
      expect(rows.map((row) => row.knowledge_id).sort()).toEqual([
        "brief-hit-alpha",
        "brief-hit-beta",
      ]);
      expect(
        rows.map((row) => (JSON.parse(row.details as string) as { knowledgeType: string }).knowledgeType).sort(),
      ).toEqual(["decision", "pitfall"]);
    });
  });

  test("沒有相關知識時不寫入任何命中事件", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, {
        knowledgeId: "brief-hit-other-scope",
        scopePaths: ["docs/**"],
      });
      const work = dataOf<WorkData>(
        await callTool(workCreate, { title: "無相關知識", scopePaths: ["src/work/crud.ts"] }, fixture),
      ).work;

      const detail = dataOf<Record<string, unknown>>(
        await callTool(workGet, { id: work.id, format: "full" }, fixture),
      );
      expect(relatedKnowledgeOf(detail)).toHaveLength(0);
      expect(usageRows(fixture)).toHaveLength(0);
    });
  });

  test("唯讀資料庫寫入失敗時 work_get 仍完整回傳", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, {
        knowledgeId: "brief-hit-readonly",
        type: "decision",
        scopePaths: ["src/work/**"],
      });
      const work = dataOf<WorkData>(
        await callTool(workCreate, { title: "唯讀資料庫", scopePaths: ["src/work/crud.ts"] }, fixture),
      ).work;

      const readonly = new Database(join(fixture.home, "smilework.db"), { readonly: true });
      try {
        const result = await runTool(
          workGet,
          { id: work.id, format: "full" },
          { env: fixture.env, cwd: fixture.repo, db: readonly, registerProject: false },
        );
        expect(result.isError).toBe(false);
        const block = result.content[0];
        const payload = JSON.parse(
          block?.type === "text" ? block.text : "{}",
        ) as Record<string, unknown>;
        expect(payload.ok).toBe(true);
        expect(relatedKnowledgeOf(payload.data as Record<string, unknown>)).toHaveLength(1);
      } finally {
        readonly.close();
      }

      expect(usageRows(fixture)).toHaveLength(0);
    });
  });
});
