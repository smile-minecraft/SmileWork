import { describe, expect, test } from "bun:test";
import { migrate, schemaVersion } from "../../../src/db/migrate.ts";
import { expectFail, expectOk, withWorkTools } from "./helpers.ts";

describe("工作類型與驗證設定", () => {
  test("未指定時 workType 為 null、requireRepro 關閉、沒有驗證次數上限", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "預設值" })).data.work;
      expect(work).toMatchObject({
        workType: null,
        requireRepro: false,
        maxVerifyAttempts: null,
      });
    });
  });

  test("bugfix 預設開啟 requireRepro，其他類型預設關閉", async () => {
    await withWorkTools(async (context) => {
      const bugfix = expectOk(
        await context.call("work_create", { title: "修缺陷", workType: "bugfix" }),
      ).data.work;
      expect(bugfix).toMatchObject({ workType: "bugfix", requireRepro: true });

      for (const workType of ["feature", "refactor", "chore"] as const) {
        const work = expectOk(
          await context.call("work_create", { title: workType, workType }),
        ).data.work;
        expect(work).toMatchObject({ workType, requireRepro: false });
      }

      const explicit = expectOk(
        await context.call("work_create", {
          title: "文件型 bugfix",
          workType: "bugfix",
          requireRepro: false,
        }),
      ).data.work;
      expect(explicit.requireRepro).toBe(false);
    });
  });

  test("maxVerifyAttempts 必須是正整數，建立與更新都接受", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(
        await context.call("work_create", {
          title: "有上限",
          workType: "feature",
          maxVerifyAttempts: 3,
        }),
      ).data.work;
      expect(work.maxVerifyAttempts).toBe(3);

      const invalid = expectFail(
        await context.call("work_create", {
          title: "不合法",
          maxVerifyAttempts: 0,
        }),
      );
      expect(invalid.code).toBe("VALIDATION_ERROR");

      const updated = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          maxVerifyAttempts: 5,
          requireRepro: true,
          workType: "refactor",
        }),
      ).data.work;
      expect(updated).toMatchObject({
        workType: "refactor",
        requireRepro: true,
        maxVerifyAttempts: 5,
      });

      const cleared = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: updated.version,
          workType: null,
          maxVerifyAttempts: null,
        }),
      ).data.work;
      expect(cleared).toMatchObject({
        workType: null,
        requireRepro: true,
        maxVerifyAttempts: null,
      });
    });
  });

  test("既有資料庫的舊資料列在 migration 後讀到相容的預設值", async () => {
    await withWorkTools(async (context) => {
      const existing = expectOk(
        await context.call("work_create", { title: "舊資料" }),
      ).data.work;

      // 模擬 migration 前寫入的資料列：只填舊欄位。
      const db = context.openDb();
      try {
        expect(schemaVersion(db)).toBe(5);
        expect(migrate(db)).toBe(0);

        const now = new Date().toISOString();
        db.query(
          `INSERT INTO work_items (
             work_id, project_id, kind, title, status, owner, priority, version,
             created_at, updated_at, created_by, updated_by
           ) VALUES (?, ?, 'task', '舊工作', 'open', 'build', 'normal', 1, ?, ?, 'build', 'build')`,
        ).run("work-legacy-1", existing.projectId, now, now);

        const columns = db
          .query<{ name: string; dflt_value: string | null; notnull: number }, []>(
            "PRAGMA table_info(work_items)",
          )
          .all();
        const added = new Map(columns.map((column) => [column.name, column]));
        expect(added.get("work_type")).toMatchObject({ notnull: 0 });
        expect(added.get("require_repro")).toMatchObject({ notnull: 1, dflt_value: "0" });
        expect(added.get("max_verify_attempts")).toMatchObject({ notnull: 0 });
        expect(added.get("worktree_path")).toMatchObject({ notnull: 0, dflt_value: null });
        expect(added.get("branch_name")).toMatchObject({ notnull: 0, dflt_value: null });

        expect(() =>
          db
            .query(
              `INSERT INTO work_items (
                 work_id, project_id, kind, title, status, owner, priority, version,
                 work_type, created_at, updated_at, created_by, updated_by
               ) VALUES (?, ?, 'task', '壞資料', 'open', 'build', 'normal', 1, 'nope', ?, ?, 'build', 'build')`,
            )
            .run("work-legacy-2", existing.projectId, now, now),
        ).toThrow();
      } finally {
        db.close();
      }

      const legacy = expectOk(await context.call("work_get", { id: "work-legacy-1" })).data.work;
      expect(legacy).toMatchObject({
        workType: null,
        requireRepro: false,
        maxVerifyAttempts: null,
        status: "open",
      });
    });
  });
});
