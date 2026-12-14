import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { migrate, migrationsDirectory, openDatabase } from "../../src/db/index.ts";
import { withTempDir, withTempHome } from "../helpers/temp.ts";

const REQUIRED_TABLES = [
  "events",
  "evidence",
  "id_mappings",
  "idempotency_keys",
  "knowledge_entries",
  "knowledge_versions",
  "metadata",
  "project_worktrees",
  "projects",
  "run_telemetry",
  "schema_migrations",
  "signals",
  "usage_events",
  "work_dependencies",
  "work_items",
] as const;

const REQUIRED_INDEXES = [
  "idx_events_work",
  "idx_evidence_work",
  "idx_id_mappings_target",
  "idx_knowledge_entries_scope",
  "idx_knowledge_entries_status",
  "idx_knowledge_versions_sha",
  "idx_project_worktrees_path",
  "idx_run_telemetry_prefix",
  "idx_run_telemetry_slice",
  "idx_run_telemetry_work",
  "idx_projects_common_dir",
  "idx_signals_code",
  "idx_signals_kind",
  "idx_signals_status",
  "idx_usage_events_knowledge",
  "idx_work_dependencies_dep",
  "idx_work_items_lease",
  "idx_work_items_plan",
  "idx_work_items_project_status",
] as const;

/**
 * 模擬另一個程序在我們檢查完欄位之後、補欄位之前插隊：
 * 第一次查 schema_migrations 欄位時先讓對方補上 sha256，再回報舊的欄位清單。
 */
function racingSchemaUpgrade(db: Database, addColumn: () => void): Database {
  let firstLook = true;
  return new Proxy(db, {
    get(target, property) {
      if (property === "query") {
        return (sql: string) => {
          const statement = target.query(sql);
          if (!firstLook || !sql.includes("table_info(schema_migrations)")) return statement;
          firstLook = false;
          addColumn();
          return {
            all: () => [{ name: "version" }, { name: "name" }, { name: "applied_at" }],
          };
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as Database;
}

describe("資料庫與 migration", () => {
  test("migration 目錄可由原始碼佈局找到", () => {
    expect(existsSync(join(migrationsDirectory({}), "0001_initial.sql"))).toBe(true);
  });

  test("空資料庫可跑到最新 migration，並建立全部表與索引", async () => {
    await withTempHome("migrate", async (home) => {
      const db = openDatabase({ home });
      try {
        const tables = db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
          .all()
          .map((row) => row.name);
        for (const table of REQUIRED_TABLES) {
          expect(tables).toContain(table);
        }

        const indexes = db
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' ORDER BY name")
          .all()
          .map((row) => row.name);
        for (const index of REQUIRED_INDEXES) {
          expect(indexes).toContain(index);
        }

        const migrations = db
          .query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version")
          .all()
          .map((row) => row.version);
        expect(migrations).toEqual([1, 2, 3, 4, 5, 6, 7]);
      } finally {
        db.close();
      }
    });
  });

  test("0005 可套用在既有資料庫，舊工作列的新欄位為 NULL", async () => {
    await withTempDir("migrate-worktree-binding", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const source = migrationsDirectory({});
      const earlier = [
        "0001_initial.sql",
        "0002_work_base_commit.sql",
        "0003_knowledge_scope_paths.sql",
        "0004_work_gates_and_loop_guard.sql",
      ];
      for (const name of earlier) {
        writeFileSync(join(migrations, name), readFileSync(join(source, name), "utf8"), "utf8");
      }
      const dbPath = join(dir, "db.sqlite");
      const first = new Database(dbPath);
      migrate(first, migrations);
      const now = new Date().toISOString();
      first
        .query(
          `INSERT INTO projects (project_id, common_dir, root_path, created_at, updated_at, last_seen_at)
           VALUES ('legacy-project', '/tmp/legacy/.git', '/tmp/legacy', ?, ?, ?)`,
        )
        .run(now, now, now);
      first
        .query(
          `INSERT INTO work_items (
             work_id, project_id, kind, title, status, owner, priority,
             created_at, updated_at, created_by, updated_by
           ) VALUES ('legacy-work', 'legacy-project', 'task', '舊工作', 'open', 'build', 'normal', ?, ?, 'build', 'build')`,
        )
        .run(now, now);
      first.close();

      writeFileSync(
        join(migrations, "0005_work_worktree_binding.sql"),
        readFileSync(join(source, "0005_work_worktree_binding.sql"), "utf8"),
        "utf8",
      );
      const second = new Database(dbPath);
      try {
        expect(migrate(second, migrations)).toBe(1);
        const row = second
          .query<{ worktree_path: string | null; branch_name: string | null }, []>(
            "SELECT worktree_path, branch_name FROM work_items WHERE work_id = 'legacy-work'",
          )
          .get();
        expect(row).toEqual({ worktree_path: null, branch_name: null });
      } finally {
        second.close();
      }
    });
  });

  test("0006 可套用在既有資料庫，租約欄位為 NULL 且 telemetry 有約束", async () => {
    await withTempDir("migrate-swarm-leases", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const source = migrationsDirectory({});
      const earlier = [
        "0001_initial.sql",
        "0002_work_base_commit.sql",
        "0003_knowledge_scope_paths.sql",
        "0004_work_gates_and_loop_guard.sql",
        "0005_work_worktree_binding.sql",
      ];
      for (const name of earlier) {
        writeFileSync(join(migrations, name), readFileSync(join(source, name), "utf8"), "utf8");
      }
      const dbPath = join(dir, "db.sqlite");
      const first = new Database(dbPath);
      migrate(first, migrations);
      const now = new Date().toISOString();
      first
        .query(
          `INSERT INTO projects (project_id, common_dir, root_path, created_at, updated_at, last_seen_at)
           VALUES ('legacy-project', '/tmp/legacy/.git', '/tmp/legacy', ?, ?, ?)`,
        )
        .run(now, now, now);
      first
        .query(
          `INSERT INTO work_items (
             work_id, project_id, kind, title, status, owner, priority,
             created_at, updated_at, created_by, updated_by
           ) VALUES ('legacy-work', 'legacy-project', 'task', '舊工作', 'open', 'build', 'normal', ?, ?, 'build', 'build')`,
        )
        .run(now, now);
      first.close();

      writeFileSync(
        join(migrations, "0006_swarm_leases_and_telemetry.sql"),
        readFileSync(join(source, "0006_swarm_leases_and_telemetry.sql"), "utf8"),
        "utf8",
      );
      const second = new Database(dbPath);
      try {
        expect(migrate(second, migrations)).toBe(1);
        const row = second
          .query<
            {
              worker_session_id: string | null;
              lease_expires_at: string | null;
              completed_commit: string | null;
            },
            []
          >(
            "SELECT worker_session_id, lease_expires_at, completed_commit FROM work_items WHERE work_id = 'legacy-work'",
          )
          .get();
        expect(row).toEqual({
          worker_session_id: null,
          lease_expires_at: null,
          completed_commit: null,
        });

        const telemetry = second
          .query<{ name: string }, []>(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'run_telemetry'",
          )
          .get();
        expect(telemetry?.name).toBe("run_telemetry");

        const insert = (overrides: Record<string, unknown>): void => {
          const values = {
            run_id: `run-${Math.random()}`,
            session_id: "session-1",
            harness: "opencode",
            model: "test-model",
            started_at: now,
            ended_at: now,
            duration_ms: 10,
            stop_reason: "completed",
            ingested_at: now,
            ...overrides,
          };
          second
            .query(
              `INSERT INTO run_telemetry (
                 run_id, session_id, harness, model, started_at, ended_at, duration_ms, stop_reason, ingested_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              values.run_id as string,
              values.session_id as string,
              values.harness as string,
              values.model as string,
              values.started_at as string,
              values.ended_at as string,
              values.duration_ms as number,
              values.stop_reason as string,
              values.ingested_at as string,
            );
        };

        expect(() => insert({})).not.toThrow();
        expect(() => insert({ stop_reason: "melted" })).toThrow();
        expect(() =>
          second
            .query(
              `INSERT INTO run_telemetry (
                 run_id, session_id, harness, model, started_at, ended_at, duration_ms, stop_reason,
                 input_tokens, ingested_at
               ) VALUES ('negative', 'session-1', 'opencode', 'test-model', ?, ?, 10, 'completed', -1, ?)`,
            )
            .run(now, now, now),
        ).toThrow();
      } finally {
        second.close();
      }
    });
  });

  test("0007 放寬 telemetry 約束並從 raw_json 回填計數器、欄位與歸屬", async () => {
    await withTempDir("migrate-telemetry-v04", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const source = migrationsDirectory({});
      const earlier = [
        "0001_initial.sql",
        "0002_work_base_commit.sql",
        "0003_knowledge_scope_paths.sql",
        "0004_work_gates_and_loop_guard.sql",
        "0005_work_worktree_binding.sql",
        "0006_swarm_leases_and_telemetry.sql",
      ];
      for (const name of earlier) {
        writeFileSync(join(migrations, name), readFileSync(join(source, name), "utf8"), "utf8");
      }

      const dbPath = join(dir, "db.sqlite");
      const first = new Database(dbPath);
      migrate(first, migrations);

      const now = new Date().toISOString();
      const insertProject = (projectId: string): void => {
        first
          .query(
            `INSERT INTO projects (project_id, common_dir, root_path, created_at, updated_at, last_seen_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(projectId, `/tmp/${projectId}/.git`, `/tmp/${projectId}`, now, now, now);
      };
      insertProject("legacy-project");
      insertProject("other-project");
      first
        .query(
          `INSERT INTO work_items (
             work_id, project_id, kind, title, status, owner, priority,
             created_at, updated_at, created_by, updated_by
           ) VALUES ('legacy-work', 'legacy-project', 'task', '舊工作', 'open', 'build', 'normal', ?, ?, 'build', 'build')`,
        )
        .run(now, now);

      const nestedRaw = JSON.stringify({
        runId: "legacy-nested",
        sessionId: "legacy-session",
        tokens: { input: 7000, cacheRead: 2000, cacheWrite: 100, output: 300 },
        cache: {
          promptCacheReadRatio: 0.22,
          brokerCacheHits: 5,
          brokerCacheMisses: 1,
          brokerCacheRejections: 2,
          prefixDriftCount: 4,
        },
        codeMode: { execCalls: 6, searchCalls: 1, hostCalls: 8 },
        guardrails: {
          preflightRejects: 2,
          sandboxOomKills: 1,
          sandboxTimeouts: 3,
          outputSpillCount: 4,
          policyDenies: 5,
          loopBreakerTrips: 6,
          compactionCount: 7,
          execQueueWaitMs: 90,
          ramThrottleMs: 12,
        },
        tags: { workId: "legacy-work", projectId: "legacy-project" },
        baseCommit: "aaaa0001",
        completedCommit: "bbbb0002",
      });
      const insertLegacy = (runId: string, raw: string, overrides: Record<string, string> = {}): void => {
        first
          .query(
            `INSERT INTO run_telemetry (
               run_id, session_id, project_id, harness, model, started_at, ended_at, duration_ms,
               stop_reason, max_steps, steps, input_tokens, raw_json, ingested_at
             ) VALUES (?, 'legacy-session', ?, 'workbee', 'legacy-model', ?, ?, 10, 'completed', 16, 3, 0, ?, ?)`,
          )
          .run(runId, overrides.projectId ?? null, now, now, raw, now);
      };
      // 舊版解析器把巢狀計數器寫成 0，rename 後的來源仍在 raw_json 裡。
      insertLegacy("legacy-nested", nestedRaw);
      // 已經有 project_id 的列不會被 tags.projectId 覆寫。
      insertLegacy("legacy-assigned", JSON.stringify({ tags: { projectId: "other-project" } }), {
        projectId: "legacy-project",
      });
      first.close();

      writeFileSync(
        join(migrations, "0007_workbee_v04_telemetry.sql"),
        readFileSync(join(source, "0007_workbee_v04_telemetry.sql"), "utf8"),
        "utf8",
      );
      const second = new Database(dbPath);
      try {
        expect(migrate(second, migrations)).toBe(1);

        const row = second
          .query<
            {
              project_id: string | null;
              work_id: string | null;
              base_commit: string | null;
              completed_commit: string | null;
              tags_json: string | null;
              input_tokens: number;
              cache_read_tokens: number;
              cache_write_tokens: number;
              output_tokens: number;
              prefix_drift_count: number;
              broker_cache_hits: number;
              broker_cache_misses: number;
              broker_cache_rejections: number;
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
            },
            []
          >(
            `SELECT project_id, work_id, base_commit, completed_commit, tags_json,
                    input_tokens, cache_read_tokens, cache_write_tokens, output_tokens,
                    prefix_drift_count, broker_cache_hits, broker_cache_misses, broker_cache_rejections,
                    codemode_search_calls, codemode_exec_calls, codemode_host_calls,
                    preflight_rejects, sandbox_oom_kills, sandbox_timeouts, output_spill_count,
                    policy_denies, loop_breaker_trips, compaction_count, exec_queue_wait_ms, ram_throttle_ms
               FROM run_telemetry WHERE run_id = 'legacy-nested'`,
          )
          .get();
        expect(row).toMatchObject({
          project_id: "legacy-project",
          work_id: "legacy-work",
          base_commit: "aaaa0001",
          completed_commit: "bbbb0002",
          input_tokens: 7000,
          cache_read_tokens: 2000,
          cache_write_tokens: 100,
          output_tokens: 300,
          prefix_drift_count: 4,
          broker_cache_hits: 5,
          broker_cache_misses: 1,
          broker_cache_rejections: 2,
          codemode_search_calls: 1,
          codemode_exec_calls: 6,
          codemode_host_calls: 8,
          preflight_rejects: 2,
          sandbox_oom_kills: 1,
          sandbox_timeouts: 3,
          output_spill_count: 4,
          policy_denies: 5,
          loop_breaker_trips: 6,
          compaction_count: 7,
          exec_queue_wait_ms: 90,
          ram_throttle_ms: 12,
        });
        expect(JSON.parse(row?.tags_json ?? "{}")).toEqual({
          workId: "legacy-work",
          projectId: "legacy-project",
        });

        const assigned = second
          .query<{ project_id: string | null }, []>(
            "SELECT project_id FROM run_telemetry WHERE run_id = 'legacy-assigned'",
          )
          .get();
        expect(assigned?.project_id).toBe("legacy-project");

        const insert = (overrides: { stopReason?: string; maxSteps?: number } = {}): void => {
          second
            .query(
              `INSERT INTO run_telemetry (
                 run_id, session_id, harness, model, started_at, ended_at, duration_ms,
                 stop_reason, max_steps, ingested_at
               ) VALUES (?, 'session-1', 'workbee', 'test-model', ?, ?, 10, ?, ?, ?)`,
            )
            .run(
              `run-${Math.random()}`,
              now,
              now,
              overrides.stopReason ?? "completed",
              overrides.maxSteps ?? 16,
              now,
            );
        };
        expect(() => insert({ stopReason: "stalled" })).not.toThrow();
        expect(() => insert({ stopReason: "context_exhausted" })).not.toThrow();
        expect(() => insert({ maxSteps: 0 })).not.toThrow();
        expect(() => insert({ stopReason: "melted" })).toThrow();
        expect(() => insert({ maxSteps: -1 })).toThrow();
      } finally {
        second.close();
      }
    });
  });

  test("連線啟用 WAL、busy_timeout 與 foreign_keys", async () => {
    await withTempHome("pragmas", async (home) => {
      const db = openDatabase({ home });
      try {
        const journal = db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get();
        expect(journal?.journal_mode).toBe("wal");
        const busy = db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get();
        expect(busy?.timeout).toBe(15_000);
        const foreignKeys = db.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get();
        expect(foreignKeys?.foreign_keys).toBe(1);
      } finally {
        db.close();
      }
    });
  });

  test("重複開啟不會重跑 migration", async () => {
    await withTempHome("remigrate", async (home) => {
      const first = openDatabase({ home });
      first.close();
      const second = openDatabase({ home });
      try {
        const count = second
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM schema_migrations")
          .get();
        expect(count?.count).toBe(7);
      } finally {
        second.close();
      }
    });
  });

  test("SMILEWORK_HOME 決定資料庫路徑", async () => {
    await withTempHome("env-home", async (home) => {
      const db = openDatabase({ env: { SMILEWORK_HOME: home } });
      try {
        expect(existsSync(join(home, "smilework.db"))).toBe(true);
      } finally {
        db.close();
      }
    });
  });

  test("每個已套用的 migration 都記錄內容雜湊", async () => {
    await withTempHome("migrate-hash-recorded", async (home) => {
      const db = openDatabase({ home });
      try {
        const rows = db
          .query<{ version: number; sha256: string | null }, []>(
            "SELECT version, sha256 FROM schema_migrations ORDER BY version",
          )
          .all();
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.sha256).toMatch(/^[a-f0-9]{64}$/);
        }
      } finally {
        db.close();
      }
    });
  });

  test("已套用的 migration 被修改後，再次啟動會回 MIGRATION_HASH_MISMATCH", async () => {
    await withTempDir("migrate-hash-mismatch", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const file = join(migrations, "0001_test.sql");
      writeFileSync(file, "CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;\n", "utf8");
      const dbPath = join(dir, "db.sqlite");

      const first = new Database(dbPath);
      migrate(first, migrations);
      first.close();

      writeFileSync(file, "CREATE TABLE sample (id INTEGER PRIMARY KEY, name TEXT) STRICT;\n", "utf8");
      const second = new Database(dbPath);
      try {
        expect(() => migrate(second, migrations)).toThrow(
          expect.objectContaining({ code: "MIGRATION_HASH_MISMATCH" }),
        );
        const count = second
          .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM schema_migrations")
          .get();
        expect(count?.count).toBe(1);
      } finally {
        second.close();
      }
    });
  });

  test("已套用的 migration 被刪除或改名時會明確報錯", async () => {
    await withTempDir("migrate-hash-missing", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const file = join(migrations, "0001_test.sql");
      writeFileSync(file, "CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;\n", "utf8");
      const dbPath = join(dir, "db.sqlite");

      const first = new Database(dbPath);
      migrate(first, migrations);
      first.close();

      renameSync(file, join(migrations, "0001_renamed.sql"));
      const second = new Database(dbPath);
      try {
        expect(() => migrate(second, migrations)).toThrow(
          expect.objectContaining({ code: "MIGRATION_RENAMED" }),
        );
      } finally {
        second.close();
      }

      unlinkSync(join(migrations, "0001_renamed.sql"));
      const third = new Database(dbPath);
      try {
        expect(() => migrate(third, migrations)).toThrow(
          expect.objectContaining({ code: "MIGRATION_FILE_MISSING" }),
        );
      } finally {
        third.close();
      }
    });
  });

  test("舊資料庫沒有雜湊時會補記目前檔案的雜湊", async () => {
    await withTempDir("migrate-hash-backfill", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const file = join(migrations, "0001_test.sql");
      writeFileSync(file, "CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;\n", "utf8");
      const dbPath = join(dir, "db.sqlite");

      const db = new Database(dbPath);
      try {
        db.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (1, '0001_test.sql', '2026-01-01T00:00:00.000Z');
        `);

        expect(migrate(db, migrations)).toBe(0);
        const row = db
          .query<{ sha256: string | null }, [number]>(
            "SELECT sha256 FROM schema_migrations WHERE version = ?",
          )
          .get(1);
        expect(row?.sha256).toMatch(/^[a-f0-9]{64}$/);
      } finally {
        db.close();
      }
    });
  });

  test("舊資料列沒有雜湊但檔名不符時，第一次啟動就報 MIGRATION_RENAMED", async () => {
    await withTempDir("migrate-hash-legacy-renamed", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      writeFileSync(
        join(migrations, "0001_renamed.sql"),
        "CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;\n",
        "utf8",
      );
      const dbPath = join(dir, "db.sqlite");

      const db = new Database(dbPath);
      try {
        db.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          ) STRICT;
          CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;
          INSERT INTO schema_migrations (version, name, applied_at)
          VALUES (1, '0001_original.sql', '2026-01-01T00:00:00.000Z');
        `);

        expect(() => migrate(db, migrations)).toThrow(
          expect.objectContaining({ code: "MIGRATION_RENAMED" }),
        );
      } finally {
        db.close();
      }
    });
  });

  test("雜湊不符時不會套用後面的新 migration", async () => {
    await withTempDir("migrate-hash-stops", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      const firstFile = join(migrations, "0001_first.sql");
      writeFileSync(firstFile, "CREATE TABLE first_table (id INTEGER PRIMARY KEY) STRICT;\n", "utf8");
      writeFileSync(
        join(migrations, "0002_second.sql"),
        "CREATE TABLE second_table (id INTEGER PRIMARY KEY) STRICT;\n",
        "utf8",
      );
      const dbPath = join(dir, "db.sqlite");

      const first = new Database(dbPath);
      migrate(first, migrations);
      first.close();

      writeFileSync(firstFile, "CREATE TABLE first_table (id INTEGER PRIMARY KEY, note TEXT) STRICT;\n", "utf8");
      writeFileSync(
        join(migrations, "0003_third.sql"),
        "CREATE TABLE third_table (id INTEGER PRIMARY KEY) STRICT;\n",
        "utf8",
      );

      const second = new Database(dbPath);
      try {
        expect(() => migrate(second, migrations)).toThrow(
          expect.objectContaining({ code: "MIGRATION_HASH_MISMATCH" }),
        );
        const tables = second
          .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all()
          .map((row) => row.name);
        expect(tables).not.toContain("third_table");
        const versions = second
          .query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version")
          .all()
          .map((row) => row.version);
        expect(versions).toEqual([1, 2]);
      } finally {
        second.close();
      }
    });
  });

  test("另一個程序同時補上 sha256 欄位時，migrate 不會撞 duplicate column", async () => {
    await withTempDir("migrate-alter-race", async (dir) => {
      const migrations = join(dir, "migrations");
      mkdirSync(migrations);
      writeFileSync(
        join(migrations, "0001_test.sql"),
        "CREATE TABLE sample (id INTEGER PRIMARY KEY) STRICT;\n",
        "utf8",
      );
      const dbPath = join(dir, "db.sqlite");

      const setup = new Database(dbPath);
      try {
        setup.exec(`
          CREATE TABLE schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL
          ) STRICT;
        `);
      } finally {
        setup.close();
      }

      const db = new Database(dbPath);
      try {
        const raced = racingSchemaUpgrade(db, () => {
          const other = new Database(dbPath);
          try {
            other.exec("ALTER TABLE schema_migrations ADD COLUMN sha256 TEXT");
          } finally {
            other.close();
          }
        });

        expect(migrate(raced, migrations)).toBe(1);
        const columns = db
          .query<{ name: string }, []>("PRAGMA table_info(schema_migrations)")
          .all()
          .map((column) => column.name);
        expect(columns).toContain("sha256");
      } finally {
        db.close();
      }
    });
  });

  test("外鍵限制生效，孤兒工作項目被拒絕", async () => {
    await withTempHome("foreign-key", async (home) => {
      const db = openDatabase({ home });
      try {
        expect(() =>
          db
            .query(
              `INSERT INTO work_items (work_id, project_id, kind, title, status, owner, priority, created_at, updated_at, created_by, updated_by)
               VALUES ('orphan', 'missing-project', 'task', '孤兒', 'open', 'build', 'normal', 'now', 'now', 'build', 'build')`,
            )
            .run(),
        ).toThrow();
      } finally {
        db.close();
      }
    });
  });
});
