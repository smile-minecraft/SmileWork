import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../src/db/index.ts";
import { ingestTelemetry } from "../../src/telemetry/index.ts";
import { insertTestProject, insertTestWorkItem } from "../helpers/db.ts";
import { withTempDir, withTempHome } from "../helpers/temp.ts";
import { cleanEnvironment, parseJson, runCli } from "../cli/helpers.ts";

interface Fixture {
  home: string;
  root: string;
  dataDir: string;
  sourcePath: string;
  env: NodeJS.ProcessEnv;
  db: Database;
}

async function withTelemetryFixture(
  run: (fixture: Fixture) => void | Promise<void>,
  options: { createDataDir?: boolean } = {},
): Promise<void> {
  await withTempHome("telemetry", async (home, root) => {
    const dataDir = join(root, "workbee-data");
    if (options.createDataDir !== false) mkdirSync(dataDir, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: join(root, "user-home"),
      SMILEWORK_HOME: home,
      SMILEWORK_WORKBEE_DATA_DIR: dataDir,
    };
    const db = openDatabase({ home });
    try {
      await run({
        home,
        root,
        dataDir,
        sourcePath: join(dataDir, "telemetry.jsonl"),
        env,
        db,
      });
    } finally {
      db.close();
    }
  });
}

let runCounter = 0;

interface TelemetryLineInput {
  runId?: string;
  sessionId?: string;
  projectId?: string | null;
  workId?: string | null;
  projectRoot?: string | null;
  stopReason?: string;
  durationMs?: number;
  steps?: number;
  inputTokens?: number;
  extras?: Record<string, unknown>;
}

/** 產生一筆符合契約的 JSONL 行；預設值讓各測試只需要覆寫關心的欄位。 */
function telemetryLine(input: TelemetryLineInput = {}): string {
  runCounter += 1;
  return JSON.stringify({
    runId: input.runId ?? `wb-${runCounter}`,
    sessionId: input.sessionId ?? "session-1",
    projectId: input.projectId ?? null,
    workId: input.workId ?? null,
    projectRoot: input.projectRoot ?? null,
    worktreePath: null,
    branchName: "main",
    harness: "workbee",
    harnessVersion: "0.5.0",
    model: "test-model",
    profile: "editor",
    promptPrefixHash: "blake3:aaaa",
    startedAt: "2026-12-04T00:00:00.000Z",
    endedAt: "2026-12-04T00:01:00.000Z",
    durationMs: input.durationMs ?? 60_000,
    stopReason: input.stopReason ?? "completed",
    steps: input.steps ?? 4,
    maxSteps: 16,
    inputTokens: input.inputTokens ?? 1000,
    ...input.extras,
  });
}

function writeLines(path: string, lines: readonly string[], trailingNewline = true): void {
  const body = lines.join("\n") + (trailingNewline && lines.length > 0 ? "\n" : "");
  writeFileSync(path, body, "utf8");
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

describe("telemetry ingest", () => {
  test("首次匯入會寫入 run_telemetry 並記錄游標", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      writeLines(sourcePath, [telemetryLine({ runId: "wb-a" }), telemetryLine({ runId: "wb-b" })]);

      const report = ingestTelemetry({ env, db });

      expect(report.warnings).toEqual([]);
      expect(report.inserted).toBe(2);
      expect(report.duplicates).toBe(0);
      expect(report.skipped).toBe(0);
      expect(report.inode).toBe(statSync(sourcePath).ino);
      expect(report.offset).toBe(readFileSync(sourcePath).length);

      const rows = db
        .query<{ run_id: string; session_id: string; harness: string; stop_reason: string }, []>(
          "SELECT run_id, session_id, harness, stop_reason FROM run_telemetry ORDER BY run_id",
        )
        .all();
      expect(rows).toEqual([
        { run_id: "wb-a", session_id: "session-1", harness: "workbee", stop_reason: "completed" },
        { run_id: "wb-b", session_id: "session-1", harness: "workbee", stop_reason: "completed" },
      ]);

      const meta = db
        .query<{ key: string; value: string }, []>(
          "SELECT key, value FROM metadata WHERE key IN ('telemetry.workbee.inode', 'telemetry.workbee.offset')",
        )
        .all();
      expect(meta).toHaveLength(2);
    });
  });

  test("未知鍵被忽略，選填欄位缺省時套用預設值", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      writeLines(sourcePath, [
        JSON.stringify({
          runId: "wb-defaults",
          sessionId: "session-1",
          harness: "workbee",
          model: "test-model",
          startedAt: "2026-12-04T00:00:00.000Z",
          endedAt: "2026-12-04T00:01:00.000Z",
          durationMs: 1000,
          stopReason: "max_steps",
          unknownKey: "ignored",
          nested: { a: 1 },
        }),
      ]);

      const report = ingestTelemetry({ env, db });
      expect(report.inserted).toBe(1);

      const row = db
        .query<{ max_steps: number; steps: number; input_tokens: number; project_id: string | null }, []>(
          "SELECT max_steps, steps, input_tokens, project_id FROM run_telemetry WHERE run_id = 'wb-defaults'",
        )
        .get();
      expect(row).toEqual({ max_steps: 16, steps: 0, input_tokens: 0, project_id: null });
    });
  });

  test("重跑不重複插入，重複筆數計入 duplicates", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      writeLines(sourcePath, [telemetryLine({ runId: "wb-a" }), telemetryLine({ runId: "wb-b" })]);
      expect(ingestTelemetry({ env, db }).inserted).toBe(2);

      const second = ingestTelemetry({ env, db });
      expect(second.inserted).toBe(0);
      expect(second.duplicates).toBe(0);
      expect(second.skipped).toBe(0);

      // 游標被清掉時會從頭重讀，靠 run_id 去重。
      db.query("DELETE FROM metadata WHERE key LIKE 'telemetry.workbee.%'").run();
      const third = ingestTelemetry({ env, db });
      expect(third.inserted).toBe(0);
      expect(third.duplicates).toBe(2);
      expect(
        db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry").get()?.count,
      ).toBe(2);
    });
  });

  test("追加內容後只讀新行，offset 以位元組計算", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      const first = telemetryLine({ runId: "wb-a", extras: { profile: "編輯器" } });
      writeLines(sourcePath, [first]);
      const initial = ingestTelemetry({ env, db });
      expect(initial.inserted).toBe(1);
      expect(initial.offset).toBe(Buffer.byteLength(`${first}\n`));

      appendFileSync(sourcePath, `${telemetryLine({ runId: "wb-b" })}\n`, "utf8");
      const second = ingestTelemetry({ env, db });

      expect(second.inserted).toBe(1);
      expect(second.offset).toBe(readFileSync(sourcePath).length);
      expect(
        db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry").get()?.count,
      ).toBe(2);
    });
  });

  test("沒有換行結尾的半行留給下一次匯入", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      const complete = telemetryLine({ runId: "wb-a" });
      const pending = telemetryLine({ runId: "wb-b" });
      writeFileSync(sourcePath, `${complete}\n${pending.slice(0, 30)}`, "utf8");

      const first = ingestTelemetry({ env, db });
      expect(first.inserted).toBe(1);
      expect(first.offset).toBe(Buffer.byteLength(`${complete}\n`));

      appendFileSync(sourcePath, `${pending.slice(30)}\n`, "utf8");
      const second = ingestTelemetry({ env, db });
      expect(second.inserted).toBe(1);
      expect(second.offset).toBe(readFileSync(sourcePath).length);
      expect(
        db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry").get()?.count,
      ).toBe(2);
    });
  });

  test("輪替後先補讀 .1 殘餘行，再從新檔開頭讀", async () => {
    await withTelemetryFixture(({ dataDir, sourcePath, env, db }) => {
      const first = telemetryLine({ runId: "wb-a" });
      writeLines(sourcePath, [first]);
      expect(ingestTelemetry({ env, db }).inserted).toBe(1);

      // WorkBee 先把殘餘行寫進舊檔，再原子 rename 成 .1 並建立新檔。
      appendFileSync(sourcePath, `${telemetryLine({ runId: "wb-b" })}\n`, "utf8");
      renameSync(sourcePath, join(dataDir, "telemetry.jsonl.1"));
      writeLines(sourcePath, [telemetryLine({ runId: "wb-c" }), telemetryLine({ runId: "wb-d" })]);

      const rotated = ingestTelemetry({ env, db });
      expect(rotated.rotated).toBe(true);
      expect(rotated.warnings).toEqual([]);
      expect(rotated.inserted).toBe(3);
      expect(rotated.offset).toBe(readFileSync(sourcePath).length);

      const ids = db
        .query<{ run_id: string }, []>("SELECT run_id FROM run_telemetry ORDER BY run_id")
        .all()
        .map((row) => row.run_id);
      expect(ids).toEqual(["wb-a", "wb-b", "wb-c", "wb-d"]);
    });
  });

  test("檔案被截斷時從頭重讀且不重複", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      writeLines(sourcePath, [telemetryLine({ runId: "wb-a" }), telemetryLine({ runId: "wb-b" })]);
      expect(ingestTelemetry({ env, db }).inserted).toBe(2);

      writeLines(sourcePath, [telemetryLine({ runId: "wb-c" })]);
      const report = ingestTelemetry({ env, db });

      expect(report.truncated).toBe(true);
      expect(report.inserted).toBe(1);
      expect(report.offset).toBe(readFileSync(sourcePath).length);
      expect(
        db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM run_telemetry").get()?.count,
      ).toBe(3);
    });
  });

  test("畸形行與非法 stopReason 被跳過但不中斷批次", async () => {
    await withTelemetryFixture(({ sourcePath, env, db }) => {
      writeLines(sourcePath, [
        telemetryLine({ runId: "wb-good-1" }),
        "{ this is not json",
        telemetryLine({ runId: "wb-bad-stop", stopReason: "exploded" }),
        JSON.stringify({ runId: "wb-missing", sessionId: "s" }),
        telemetryLine({ runId: "wb-negative", durationMs: -1 }),
        telemetryLine({ runId: "wb-float", inputTokens: 1.5 }),
        telemetryLine({ runId: "wb-good-2" }),
      ]);

      const report = ingestTelemetry({ env, db });

      expect(report.inserted).toBe(2);
      expect(report.skipped).toBe(5);
      const reasons = new Map(report.skippedReasons.map((item) => [`${item.reason}:${item.field ?? ""}`, item]));
      expect(reasons.has("invalid-json:")).toBe(true);
      expect(reasons.get("invalid-field:stopReason")?.count).toBe(1);
      expect(reasons.get("missing-field:harness")?.count).toBe(1);
      expect(reasons.get("invalid-field:durationMs")?.count).toBe(1);
      expect(reasons.get("invalid-field:inputTokens")?.count).toBe(1);

      // 跳過的行仍然被視為已讀，游標前進到檔尾。
      expect(report.offset).toBe(readFileSync(sourcePath).length);
      expect(
        db.query<{ run_id: string }, []>("SELECT run_id FROM run_telemetry ORDER BY run_id").all().map((r) => r.run_id),
      ).toEqual(["wb-good-1", "wb-good-2"]);
    });
  });

  test("project_id 四段補齊：JSON、workId、projectRoot 與 NULL", async () => {
    await withTelemetryFixture(({ root, sourcePath, env, db }) => {
      const directProject = insertTestProject(db, "proj-direct");
      const workProject = insertTestProject(db, "proj-work");
      const workId = insertTestWorkItem(db, { projectId: workProject, workId: "work-1" });

      const rootProject = insertTestProject(db, "proj-root");
      db.query("UPDATE projects SET root_path = ? WHERE project_id = ?").run(
        join(root, "repo-root"),
        rootProject,
      );

      const worktreeProject = insertTestProject(db, "proj-worktree");
      const worktreePath = join(root, "repo-wt");
      const now = new Date().toISOString();
      db.query(
        `INSERT INTO project_worktrees (project_id, worktree_path, git_dir, created_at, last_seen_at)
         VALUES (?, ?, NULL, ?, ?)`,
      ).run(worktreeProject, worktreePath, now, now);

      expect(directProject).toBe("proj-direct");
      writeLines(sourcePath, [
        telemetryLine({ runId: "wb-json", projectId: directProject }),
        telemetryLine({ runId: "wb-work", workId }),
        telemetryLine({ runId: "wb-root", projectRoot: join(root, "repo-root") }),
        telemetryLine({ runId: "wb-worktree", projectRoot: worktreePath }),
        // 不存在的 projectId 與 workId 都視為缺省，最後落成 NULL。
        telemetryLine({ runId: "wb-null", projectId: "proj-missing", workId: "work-missing" }),
      ]);

      const report = ingestTelemetry({ env, db });
      expect(report.inserted).toBe(5);
      expect(report.skipped).toBe(0);

      const rows = db
        .query<{ run_id: string; project_id: string | null; work_id: string | null }, []>(
          "SELECT run_id, project_id, work_id FROM run_telemetry ORDER BY run_id",
        )
        .all();
      expect(rows).toEqual([
        { run_id: "wb-json", project_id: "proj-direct", work_id: null },
        { run_id: "wb-null", project_id: null, work_id: null },
        { run_id: "wb-root", project_id: "proj-root", work_id: null },
        { run_id: "wb-work", project_id: "proj-work", work_id: "work-1" },
        { run_id: "wb-worktree", project_id: "proj-worktree", work_id: null },
      ]);

      // 找不到 work_items 對照時 work_id 存 NULL，原值仍留在 raw_json。
      const raw = db
        .query<{ raw_json: string }, []>("SELECT raw_json FROM run_telemetry WHERE run_id = 'wb-null'")
        .get();
      expect(JSON.parse(raw?.raw_json ?? "{}").workId).toBe("work-missing");
    });
  });

  test("資料目錄不存在時只回 warning，不建立目錄也不動 metadata", async () => {
    await withTelemetryFixture(
      ({ dataDir, env, db }) => {
        const report = ingestTelemetry({ env, db });

        expect(report.warnings).toHaveLength(1);
        expect(report.warnings[0]).toContain(dataDir);
        expect(report.inserted).toBe(0);
        expect(report.offset).toBeNull();
        expect(existsSync(dataDir)).toBe(false);
        expect(
          db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM metadata").get()?.count,
        ).toBe(0);
      },
      { createDataDir: false },
    );
  });

  test("來源檔案在匯入前後雜湊不變", async () => {
    await withTelemetryFixture(({ dataDir, sourcePath, env, db }) => {
      writeLines(sourcePath, [telemetryLine({ runId: "wb-a" }), telemetryLine({ runId: "wb-b" })]);
      const before = sha256File(sourcePath);
      const bytes = readFileSync(sourcePath);

      ingestTelemetry({ env, db });
      ingestTelemetry({ env, db });

      expect(sha256File(sourcePath)).toBe(before);
      expect(readFileSync(sourcePath).equals(bytes)).toBe(true);
      expect(existsSync(join(dataDir, "telemetry.jsonl.1"))).toBe(false);
    });
  });

  test("CLI telemetry ingest --json 回傳匯入報告，缺目錄時以 0 結束", async () => {
    await withTempDir("telemetry-cli", async (root) => {
      const home = join(root, "smilework-home");
      const dataDir = join(root, "workbee-data");
      mkdirSync(home, { recursive: true });
      const env = cleanEnvironment({
        HOME: join(root, "user-home"),
        SMILEWORK_HOME: home,
        SMILEWORK_WORKBEE_DATA_DIR: dataDir,
      });

      const missing = await runCli(["telemetry", "ingest", "--json"], env);
      expect(missing.exitCode).toBe(0);
      const missingPayload = parseJson<{
        telemetry: { warnings: string[]; inserted: number; sourcePath: string };
      }>(missing.stdout);
      expect(missingPayload.telemetry.inserted).toBe(0);
      expect(missingPayload.telemetry.warnings).toHaveLength(1);
      expect(missingPayload.telemetry.sourcePath).toBe(join(dataDir, "telemetry.jsonl"));
      expect(existsSync(dataDir)).toBe(false);

      mkdirSync(dataDir, { recursive: true });
      writeLines(join(dataDir, "telemetry.jsonl"), [
        telemetryLine({ runId: "wb-cli-1" }),
        telemetryLine({ runId: "wb-cli-2" }),
      ]);

      const result = await runCli(["telemetry", "ingest", "--json"], env);
      expect(result.exitCode).toBe(0);
      const payload = parseJson<{
        telemetry: { inserted: number; duplicates: number; skipped: number; offset: number | null };
      }>(result.stdout);
      expect(payload.telemetry).toMatchObject({ inserted: 2, duplicates: 0, skipped: 0 });
      expect(payload.telemetry.offset).toBe(readFileSync(join(dataDir, "telemetry.jsonl")).length);

      const again = await runCli(["telemetry", "ingest", "--json"], env);
      expect(parseJson<{ telemetry: { inserted: number } }>(again.stdout).telemetry.inserted).toBe(0);
    });
  }, 30_000);
});
