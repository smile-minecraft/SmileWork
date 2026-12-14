import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { buildTranscriptIndex, readFromOffset } from "../../src/transcripts/indexer.ts";
import { acquireBuildLock, isBuildLockActive } from "../../src/transcripts/lock.ts";
import { readTranscriptSession } from "../../src/transcripts/read.ts";
import { searchTranscripts } from "../../src/transcripts/search.ts";
import { SmileworkError } from "../../src/shared/errors.ts";
import {
  appendJsonl,
  appendOpencodeMessages,
  claudeAssistant,
  claudeUser,
  countTableRows,
  createOpencodeV1Database,
  createOpencodeV2Database,
  deleteOpencodeMessage,
  fixturePath,
  insertRawOpencodeMessage,
  readIndexEntries,
  readIndexWarnings,
  updateOpencodeMessage,
  withTranscriptEnv,
  writeClaudeJsonl,
  writeCodexJsonl,
} from "./helpers.ts";

/** WorkBee 把 session 寫在 <workbeeDataDir>/transcripts/，測試先複製 fixture 再指定該目錄。 */
function prepareWorkbeeDataDir(root: string): string {
  const dataDir = join(root, "workbee-data");
  mkdirSync(join(dataDir, "transcripts"), { recursive: true });
  cpSync(fixturePath("workbee"), join(dataDir, "transcripts"), { recursive: true });
  return dataDir;
}

/** 寫一份只有必要欄位的真實格式逐字稿；沒帶 worktree 標頭，專案只能靠遙測回推。 */
function writeWorkbeeTranscript(
  root: string,
  sessionId: string,
  records: readonly Record<string, unknown>[],
): string {
  const directory = join(root, "workbee-data", "transcripts");
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `${sessionId}.jsonl`);
  writeFileSync(file, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`, "utf8");
  return file;
}

interface MainDatabaseFixture {
  readonly projects?: readonly { projectId: string; rootPath: string }[];
  readonly worktrees?: readonly { projectId: string; path: string }[];
  readonly telemetry?: readonly {
    runId: string;
    sessionId: string;
    projectId: string | null;
    projectRoot: string | null;
    worktreePath: string | null;
    endedAt: string;
  }[];
}

/** 建立主資料庫（smilework.db）裡逐字稿歸屬會用到的三張表。 */
function createMainDatabase(path: string, fixture: MainDatabaseFixture): void {
  const db = new Database(path, { create: true });
  try {
    db.exec(`
      CREATE TABLE projects (
        project_id TEXT PRIMARY KEY,
        root_path TEXT NOT NULL
      );
      CREATE TABLE project_worktrees (
        project_id TEXT NOT NULL,
        worktree_path TEXT NOT NULL
      );
      CREATE TABLE run_telemetry (
        run_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        project_id TEXT,
        project_root TEXT,
        worktree_path TEXT,
        ended_at TEXT NOT NULL
      );
    `);
    const project = db.query("INSERT INTO projects (project_id, root_path) VALUES (?, ?)");
    for (const row of fixture.projects ?? []) project.run(row.projectId, row.rootPath);
    const worktree = db.query(
      "INSERT INTO project_worktrees (project_id, worktree_path) VALUES (?, ?)",
    );
    for (const row of fixture.worktrees ?? []) worktree.run(row.projectId, row.path);
    const telemetry = db.query(
      `INSERT INTO run_telemetry
         (run_id, session_id, project_id, project_root, worktree_path, ended_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const row of fixture.telemetry ?? []) {
      telemetry.run(
        row.runId,
        row.sessionId,
        row.projectId,
        row.projectRoot,
        row.worktreePath,
        row.endedAt,
      );
    }
  } finally {
    db.close();
  }
}

/** 把 WorkBee 索引退化成放寬契約前的樣子：state 沒有 contract、offset 已在檔尾、entries 被丟光。 */
function downgradeWorkbeeIndex(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.query("DELETE FROM entries WHERE source = 'workbee'").run();
    db.query(
      "UPDATE source_files SET state_json = json_remove(state_json, '$.contract') WHERE source = 'workbee'",
    ).run();
  } finally {
    db.close();
  }
}

function hashWorkbeeFixtures(root: string): Record<string, string> {
  const directory = join(root, "workbee-data", "transcripts");
  const hashes: Record<string, string> = {};
  for (const name of readdirSync(directory).sort()) {
    const bytes = readFileSync(join(directory, name));
    hashes[name] = createHash("sha256").update(bytes).digest("hex");
  }
  return hashes;
}

describe("增量索引", () => {
  test("新增一行只補新資料，不重複索引", async () => {
    await withTranscriptEnv("incremental-jsonl", async (context) => {
      const file = await writeClaudeJsonl(context.fakeHome, "incremental.jsonl", [
        claudeUser("first message about the queue"),
        claudeAssistant("second message about the flush"),
      ]);

      const first = buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(first.files[0]?.parsedLines).toBe(2);
      expect(first.files[0]?.addedEntries).toBe(2);
      expect(first.totals.entries).toBe(2);

      await appendJsonl(file, [
        claudeUser("third message about retry", {
          timestamp: "2026-11-01T12:05:00.000Z",
        }),
      ]);

      const second = buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(second.files[0]?.reset).toBe(false);
      expect(second.files[0]?.parsedLines).toBe(1);
      expect(second.files[0]?.fromOffset).toBeGreaterThan(0);
      expect(second.files[0]?.addedEntries).toBe(1);
      expect(second.totals.entries).toBe(3);

      const entries = readIndexEntries(context.dbPath);
      expect(entries.map((entry) => entry.text)).toEqual([
        "first message about the queue",
        "second message about the flush",
        "third message about retry",
      ]);
      expect(new Set(entries.map((entry) => entry.entry_id)).size).toBe(3);

      const third = buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(third.files[0]?.parsedLines).toBe(0);
      expect(third.files[0]?.addedEntries).toBe(0);
      expect(third.totals.entries).toBe(3);
      expect(existsSync(context.dbPath)).toBe(true);
      expect(statSync(context.dbPath).mode & 0o777).toBe(0o600);
    });
  });

  test("殘留的鎖檔（程序已結束）可以接手", async () => {
    await withTranscriptEnv("build-lock-stale", async (context) => {
      const lockPath = `${context.dbPath}.build.lock`;
      mkdirSync(context.home, { recursive: true });
      writeFileSync(
        lockPath,
        JSON.stringify({ token: "stale", pid: 999_999, startedAt: Date.now() }),
      );

      const lock = acquireBuildLock(lockPath);
      expect(lock).not.toBeNull();
      lock?.release();
    });
  });

  test("rebuild 清空索引後重建，不會留下重複資料", async () => {
    await withTranscriptEnv("rebuild", async (context) => {
      await writeClaudeJsonl(context.fakeHome, "rebuild.jsonl", [
        claudeUser("rebuild message one"),
        claudeAssistant("rebuild message two"),
      ]);
      buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(readIndexEntries(context.dbPath)).toHaveLength(2);

      const rebuilt = buildTranscriptIndex({
        env: context.env,
        dbPath: context.dbPath,
        rebuild: true,
      });
      expect(rebuilt.files.every((file) => file.reset)).toBe(true);
      expect(rebuilt.totals.entries).toBe(2);
      expect(readIndexEntries(context.dbPath)).toHaveLength(2);

      const searched = searchTranscripts(
        { query: "rebuild message" },
        { env: context.env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(searched.ok).toBe(true);
      if (!searched.ok) return;
      expect((searched.data as { results: unknown[] }).results).toHaveLength(2);
    });
  });

  test("同一時間只有一個 builder 能取得鎖", async () => {
    await withTranscriptEnv("build-lock", async (context) => {
      const lockPath = `${context.dbPath}.build.lock`;
      const lock = acquireBuildLock(lockPath);
      expect(lock).not.toBeNull();
      expect(isBuildLockActive(lockPath)).toBe(true);

      const blocked = buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(blocked.skipped).toBe(true);
      expect(blocked.reason).toBe("locked");
      expect(blocked.totals.entries).toBe(0);

      lock?.release();
      expect(isBuildLockActive(lockPath)).toBe(false);

      const built = buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(built.skipped).toBe(false);
      expect(built.reason).toBeNull();
    });
  });
});

describe("警告與來源設定", () => {
  test("讀不懂的格式不中斷其他來源", async () => {
    await withTranscriptEnv("unknown-source", async (context) => {
      const env = {
        ...context.env,
        SMILEWORK_CLAUDE_PROJECTS_DIR: fixturePath("claude"),
        SMILEWORK_CODEX_SESSIONS_DIR: fixturePath("codex"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "opencode",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const codexEntries = readIndexEntries(context.dbPath, "codex:codex-fixture-1");
      expect(codexEntries.length).toBeGreaterThan(0);

      const warnings = readIndexWarnings(context.dbPath);
      expect(warnings.some((warning) => warning.message.includes("不是有效的 JSON 行"))).toBe(true);
      expect(report.warnings.some((warning) => warning.source === "claude")).toBe(true);
    });
  });

  test("關閉來源與排除專案路徑都不會進索引", async () => {
    await withTranscriptEnv("source-settings", async (context) => {
      await writeClaudeJsonl(context.fakeHome, "claude.jsonl", [
        claudeUser("alpha project message", { cwd: "/work/alpha" }),
      ]);
      await writeCodexJsonl(context.fakeHome, "codex.jsonl", [
        {
          timestamp: "2026-11-02T09:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-settings-1", cwd: "/work/beta" },
        },
        {
          timestamp: "2026-11-02T09:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "beta project message" }],
          },
        },
      ]);

      const disabledEnv = {
        ...context.env,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "codex",
      };
      buildTranscriptIndex({ env: disabledEnv, dbPath: context.dbPath });
      expect(readIndexEntries(context.dbPath).some((entry) => entry.source === "codex")).toBe(
        false,
      );

      const excludedEnv = {
        ...context.env,
        SMILEWORK_TRANSCRIPTS_EXCLUDE_PROJECTS: "/work/alpha",
      };
      buildTranscriptIndex({ env: excludedEnv, dbPath: context.dbPath });
      const entries = readIndexEntries(context.dbPath);
      expect(entries.some((entry) => entry.project_path === "/work/alpha")).toBe(false);
      expect(entries.some((entry) => entry.project_path === "/work/beta")).toBe(true);
    });
  });
  test("關閉來源或新排除專案時會清掉既有索引", async () => {
    await withTranscriptEnv("source-cleanup", async (context) => {
      await writeClaudeJsonl(context.fakeHome, "claude.jsonl", [
        claudeUser("alpha cleanup message", { cwd: "/work/alpha" }),
      ]);
      await writeCodexJsonl(context.fakeHome, "codex.jsonl", [
        {
          timestamp: "2026-11-02T09:00:00.000Z",
          type: "session_meta",
          payload: { id: "codex-cleanup-1", cwd: "/work/beta" },
        },
        {
          timestamp: "2026-11-02T09:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text: "beta cleanup message" }],
          },
        },
      ]);

      buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      expect(countTableRows(context.dbPath, "entries", "claude")).toBe(1);
      expect(countTableRows(context.dbPath, "entries", "codex")).toBe(1);

      const disabledEnv = {
        ...context.env,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude",
      };
      buildTranscriptIndex({ env: disabledEnv, dbPath: context.dbPath });
      expect(countTableRows(context.dbPath, "entries", "claude")).toBe(0);
      expect(countTableRows(context.dbPath, "source_files", "claude")).toBe(0);
      expect(countTableRows(context.dbPath, "sessions", "claude")).toBe(0);
      expect(countTableRows(context.dbPath, "entries", "codex")).toBe(1);

      const excludedEnv = {
        ...context.env,
        SMILEWORK_TRANSCRIPTS_EXCLUDE_PROJECTS: "/work/beta",
      };
      buildTranscriptIndex({ env: excludedEnv, dbPath: context.dbPath });
      expect(countTableRows(context.dbPath, "entries", "codex")).toBe(0);
      expect(countTableRows(context.dbPath, "source_files", "codex")).toBe(0);
    });
  });
});

describe("機密遮蔽", () => {
  test("索引前就把疑似機密換成 [REDACTED]，搜尋結果也看不到原始值", async () => {
    await withTranscriptEnv("secrets", async (context) => {
      const fakeToken = `sk-test-${"a".repeat(24)}`;
      await writeClaudeJsonl(context.fakeHome, "secret.jsonl", [
        claudeUser(`deploy with api_key = "${fakeToken}" and keep going`),
      ]);

      buildTranscriptIndex({ env: context.env, dbPath: context.dbPath });
      const entries = readIndexEntries(context.dbPath);
      expect(entries).toHaveLength(1);
      expect(entries[0]?.text).toContain("[REDACTED]");
      expect(entries[0]?.text).not.toContain(fakeToken);

      const result = searchTranscripts(
        { query: "deploy" },
        { env: context.env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const data = result.data as { results: { text: string }[] };
      expect(data.results.length).toBe(1);
      expect(data.results[0]?.text).not.toContain(fakeToken);

      const redacted = searchTranscripts(
        { query: "REDACTED" },
        { env: context.env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(redacted.ok).toBe(true);
      if (!redacted.ok) return;
      const redactedData = redacted.data as { results: { text: string }[] };
      expect(redactedData.results.length).toBe(1);
      expect(redactedData.results[0]?.text).toContain("[REDACTED]");
      expect(redactedData.results[0]?.text).not.toContain(fakeToken);
    });
  });
});

describe("OpenCode 增量索引", () => {
  test("只補新訊息，訊息更新後取代舊內容", async () => {
    await withTranscriptEnv("opencode-incremental", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      const baseTime = Date.parse("2026-11-03T08:00:00.000Z");
      createOpencodeV2Database(
        dbPath,
        [{ id: "ses_incremental", directory: "/work/gamma", timeUpdated: baseTime }],
        [
          {
            id: "msg_user",
            sessionId: "ses_incremental",
            type: "user",
            seq: 1,
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { text: "First user message.", time: { created: baseTime } },
          },
        ],
      );

      const env = {
        ...context.env,
        SMILEWORK_OPENCODE_DB: dbPath,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex",
      };

      const first = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(first.opencode.changedMessages).toBe(1);
      expect(readIndexEntries(context.dbPath, "opencode:ses_incremental")).toHaveLength(1);

      appendOpencodeMessages(
        dbPath,
        [
          {
            id: "msg_assistant",
            sessionId: "ses_incremental",
            type: "assistant",
            seq: 2,
            timeCreated: baseTime + 1_000,
            timeUpdated: baseTime + 1_000,
            data: {
              content: [{ type: "text", text: "First assistant message." }],
              time: { created: baseTime + 1_000 },
            },
          },
        ],
        { sessionId: "ses_incremental", timeUpdated: baseTime + 1_000 },
      );

      const second = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(second.opencode.changedMessages).toBe(1);
      expect(readIndexEntries(context.dbPath, "opencode:ses_incremental")).toHaveLength(2);

      updateOpencodeMessage(
        dbPath,
        "msg_assistant",
        {
          content: [{ type: "text", text: "Updated assistant message." }],
          time: { created: baseTime + 1_000 },
        },
        baseTime + 2_000,
        "ses_incremental",
      );

      const third = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(third.opencode.changedMessages).toBe(1);
      const entries = readIndexEntries(context.dbPath, "opencode:ses_incremental");
      expect(entries.map((entry) => entry.text)).toEqual([
        "First user message.",
        "Updated assistant message.",
      ]);
      expect(entries.some((entry) => entry.text.includes("First assistant message."))).toBe(
        false,
      );

      const oldText = searchTranscripts(
        { query: "First assistant message" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(oldText.ok).toBe(true);
      if (!oldText.ok) return;
      expect((oldText.data as { results: unknown[] }).results).toHaveLength(0);

      const newText = searchTranscripts(
        { query: "Updated assistant message" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(newText.ok).toBe(true);
      if (!newText.ok) return;
      expect((newText.data as { results: unknown[] }).results).toHaveLength(1);
    });
  });

  test("讀不懂的 OpenCode 訊息會寫進 warnings 表並出現在搜尋結果", async () => {
    await withTranscriptEnv("opencode-warning", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      const baseTime = Date.parse("2026-11-04T08:00:00.000Z");
      createOpencodeV2Database(
        dbPath,
        [{ id: "ses_warning", directory: "/work/warning", timeUpdated: baseTime }],
        [
          {
            id: "msg_valid",
            sessionId: "ses_warning",
            type: "user",
            seq: 1,
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { text: "valid user message", time: { created: baseTime } },
          },
        ],
      );
      insertRawOpencodeMessage(dbPath, {
        id: "msg_bad",
        sessionId: "ses_warning",
        type: "user",
        seq: 2,
        timeCreated: baseTime + 1_000,
        timeUpdated: baseTime + 1_000,
        rawData: "{not valid json",
      });

      const env = {
        ...context.env,
        SMILEWORK_OPENCODE_DB: dbPath,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex",
      };
      buildTranscriptIndex({ env, dbPath: context.dbPath });

      const warnings = readIndexWarnings(context.dbPath);
      const opencodeWarning = warnings.find(
        (warning) =>
          warning.source === "opencode" &&
          warning.message === "OpenCode 訊息內容不是有效的 JSON",
      );
      expect(opencodeWarning).toBeDefined();

      const searched = searchTranscripts(
        { query: "valid user message" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(searched.ok).toBe(true);
      if (!searched.ok) return;
      const data = searched.data as {
        results: unknown[];
        warnings: { source: string; message: string }[];
      };
      expect(data.results.length).toBeGreaterThanOrEqual(1);
      expect(
        data.warnings.some(
          (warning) =>
            warning.source === "opencode" &&
            warning.message === "OpenCode 訊息內容不是有效的 JSON",
        ),
      ).toBe(true);
    });
  });

  test("刪除個別 OpenCode 訊息後不再命中", async () => {
    await withTranscriptEnv("opencode-deleted-message", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      const baseTime = Date.parse("2026-11-05T08:00:00.000Z");
      createOpencodeV2Database(
        dbPath,
        [{ id: "ses_delete", directory: "/work/delete", timeUpdated: baseTime + 1_000 }],
        [
          {
            id: "msg_keep",
            sessionId: "ses_delete",
            type: "user",
            seq: 1,
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { text: "keep user message", time: { created: baseTime } },
          },
          {
            id: "msg_remove",
            sessionId: "ses_delete",
            type: "assistant",
            seq: 2,
            timeCreated: baseTime + 1_000,
            timeUpdated: baseTime + 1_000,
            data: {
              content: [{ type: "text", text: "deleted assistant marker" }],
              time: { created: baseTime + 1_000 },
            },
          },
        ],
      );

      const env = {
        ...context.env,
        SMILEWORK_OPENCODE_DB: dbPath,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex",
      };
      buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(readIndexEntries(context.dbPath, "opencode:ses_delete")).toHaveLength(2);

      deleteOpencodeMessage(dbPath, "msg_remove", "ses_delete", baseTime + 1_000);
      buildTranscriptIndex({ env, dbPath: context.dbPath });

      const entries = readIndexEntries(context.dbPath, "opencode:ses_delete");
      expect(entries.map((entry) => entry.text)).toEqual(["keep user message"]);

      const searched = searchTranscripts(
        { query: "deleted assistant marker" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(searched.ok).toBe(true);
      if (!searched.ok) return;
      expect((searched.data as { results: unknown[] }).results).toHaveLength(0);
    });
  });
});

describe("WorkBee 來源", () => {
  test("建索引後可搜尋、以 source 篩選並讀取完整 session", async () => {
    await withTranscriptEnv("workbee-index", async (context) => {
      const dataDir = prepareWorkbeeDataDir(context.root);
      const env = { ...context.env, SMILEWORK_WORKBEE_DATA_DIR: dataDir };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);
      expect(countTableRows(context.dbPath, "entries", "workbee")).toBe(6);

      const searched = searchTranscripts(
        { query: "快取鍵" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(searched.ok).toBe(true);
      if (!searched.ok) return;
      const hits = (searched.data as { results: { source: string; sessionRef: string }[] })
        .results;
      expect(hits.length).toBeGreaterThan(0);
      expect(hits.every((hit) => hit.source === "workbee")).toBe(true);
      expect(hits.some((hit) => hit.sessionRef === "workbee:wb-session-1")).toBe(true);

      const filtered = searchTranscripts(
        { query: "快取鍵", source: "workbee" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(filtered.ok).toBe(true);
      if (!filtered.ok) return;
      expect((filtered.data as { results: unknown[] }).results.length).toBe(hits.length);

      const otherSource = searchTranscripts(
        { query: "快取鍵", source: "claude" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(otherSource.ok).toBe(true);
      if (!otherSource.ok) return;
      expect((otherSource.data as { results: unknown[] }).results).toHaveLength(0);

      const read = readTranscriptSession(
        { sessionRef: "workbee:wb-session-1" },
        { env, dbPath: context.dbPath },
      ) as { ok: boolean; data?: { entries: { text: string; toolName?: string }[] } };
      expect(read.ok).toBe(true);
      const readEntries = read.data?.entries ?? [];
      expect(readEntries).toHaveLength(4);
      expect(readEntries[0]?.text).toContain("多租戶快取失效");
      expect(readEntries[2]?.toolName).toBe("read");
      expect(readEntries[3]?.text).toContain("補上回歸測試");
    });
  });

  test("外接碟未掛載時安靜跳過，不建目錄也不影響其他來源", async () => {
    await withTranscriptEnv("workbee-unmounted", async (context) => {
      const unmounted = join(context.root, "Volumes", "WorkBee");
      const env = {
        ...context.env,
        SMILEWORK_CLAUDE_PROJECTS_DIR: fixturePath("claude"),
        SMILEWORK_WORKBEE_DATA_DIR: unmounted,
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.skipped).toBe(false);
      expect(report.errors).toEqual([]);
      expect(report.warnings.some((warning) => warning.source === "workbee")).toBe(false);
      expect(countTableRows(context.dbPath, "entries", "workbee")).toBe(0);
      expect(countTableRows(context.dbPath, "entries", "claude")).toBeGreaterThan(0);
      expect(existsSync(unmounted)).toBe(false);

      const searched = searchTranscripts(
        { query: "結案條件" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(searched.ok).toBe(true);
      if (!searched.ok) return;
      expect((searched.data as { results: unknown[] }).results.length).toBeGreaterThan(0);
    });
  });

  test("索引過程對 WorkBee 目錄全程唯讀", async () => {
    await withTranscriptEnv("workbee-readonly", async (context) => {
      const dataDir = prepareWorkbeeDataDir(context.root);
      const env = { ...context.env, SMILEWORK_WORKBEE_DATA_DIR: dataDir };
      const before = hashWorkbeeFixtures(context.root);
      const beforeMtimes = readdirSync(join(dataDir, "transcripts")).sort().map((name) =>
        statSync(join(dataDir, "transcripts", name)).mtimeMs,
      );

      buildTranscriptIndex({ env, dbPath: context.dbPath });
      buildTranscriptIndex({ env, dbPath: context.dbPath });

      expect(hashWorkbeeFixtures(context.root)).toEqual(before);
      const afterMtimes = readdirSync(join(dataDir, "transcripts")).sort().map((name) =>
        statSync(join(dataDir, "transcripts", name)).mtimeMs,
      );
      expect(afterMtimes).toEqual(beforeMtimes);
      expect(countTableRows(context.dbPath, "entries", "workbee")).toBe(6);
    });
  });

  test("沒有 worktree 標頭時，用 run_telemetry 的 session_id 回推專案根目錄", async () => {
    await withTranscriptEnv("workbee-telemetry-project", async (context) => {
      writeWorkbeeTranscript(context.root, "wb-telemetry-1", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:00:00.000Z",
          sessionId: "wb-telemetry-1",
          runId: "wb_run_t1",
          step: 1,
          role: "user",
          content: "把重試次數調成三次",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:00:05.000Z",
          sessionId: "wb-telemetry-1",
          runId: "wb_run_t1",
          step: 2,
          role: "assistant",
          content: "已調整重試次數並補上測試",
        },
      ]);
      createMainDatabase(join(context.home, "smilework.db"), {
        projects: [{ projectId: "proj-alpha", rootPath: "/work/alpha" }],
        worktrees: [{ projectId: "proj-alpha", path: "/work/alpha-worktrees/t7" }],
        telemetry: [
          {
            runId: "wb_run_t1",
            sessionId: "wb-telemetry-1",
            projectId: "proj-alpha",
            projectRoot: "/work/alpha-worktrees/t7",
            worktreePath: "/work/alpha-worktrees/t7",
            endedAt: "2026-11-06T09:06:00.000Z",
          },
        ],
      });
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: join(context.root, "workbee-data"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "workbee:wb-telemetry-1");
      expect(entries).toHaveLength(2);
      // run_telemetry 指向的是 linked worktree，索引要歸屬回主專案根目錄。
      expect(entries.every((entry) => entry.project_path === "/work/alpha")).toBe(true);
    });
  });

  test("run_telemetry 只有 project_root 時，透過 project_worktrees 歸屬回專案根目錄", async () => {
    await withTranscriptEnv("workbee-telemetry-root", async (context) => {
      writeWorkbeeTranscript(context.root, "wb-telemetry-2", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:10:00.000Z",
          sessionId: "wb-telemetry-2",
          runId: "wb_run_t2",
          step: 1,
          role: "user",
          content: "檢查 hook 有沒有被跳過",
        },
      ]);
      writeWorkbeeTranscript(context.root, "wb-telemetry-3", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:20:00.000Z",
          sessionId: "wb-telemetry-3",
          runId: "wb_run_t3",
          step: 1,
          role: "user",
          content: "沒有註冊在專案表裡的 repo",
        },
      ]);
      createMainDatabase(join(context.home, "smilework.db"), {
        projects: [{ projectId: "proj-alpha", rootPath: "/work/alpha" }],
        worktrees: [{ projectId: "proj-alpha", path: "/work/alpha-worktrees/t8" }],
        telemetry: [
          {
            runId: "wb_run_t2",
            sessionId: "wb-telemetry-2",
            projectId: null,
            projectRoot: "/work/alpha-worktrees/t8",
            worktreePath: null,
            endedAt: "2026-11-06T09:11:00.000Z",
          },
          {
            runId: "wb_run_t3",
            sessionId: "wb-telemetry-3",
            projectId: null,
            projectRoot: "/work/unregistered",
            worktreePath: null,
            endedAt: "2026-11-06T09:21:00.000Z",
          },
        ],
      });
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: join(context.root, "workbee-data"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const registered = readIndexEntries(context.dbPath, "workbee:wb-telemetry-2");
      expect(registered).toHaveLength(1);
      expect(registered.every((entry) => entry.project_path === "/work/alpha")).toBe(true);

      const unregistered = readIndexEntries(context.dbPath, "workbee:wb-telemetry-3");
      expect(unregistered).toHaveLength(1);
      expect(unregistered.every((entry) => entry.project_path === "/work/unregistered")).toBe(true);
    });
  });

  test("舊版索引的 state 沒有 contract 欄位時會整份重讀，補回被丟棄的訊息", async () => {
    await withTranscriptEnv("workbee-replay", async (context) => {
      writeWorkbeeTranscript(context.root, "wb-replay-1", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:40:00.000Z",
          sessionId: "wb-replay-1",
          runId: "wb_run_r1",
          step: 1,
          role: "user",
          content: "worktree: /work/beta\n\n舊索引漏掉的訊息",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:40:05.000Z",
          sessionId: "wb-replay-1",
          runId: "wb_run_r1",
          step: 2,
          role: "assistant",
          content: "回覆內容也要一起補回來",
        },
      ]);
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: join(context.root, "workbee-data"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(readIndexEntries(context.dbPath, "workbee:wb-replay-1")).toHaveLength(2);

      downgradeWorkbeeIndex(context.dbPath);
      expect(readIndexEntries(context.dbPath, "workbee:wb-replay-1")).toHaveLength(0);

      // 檔案沒有變動，但 state 是舊契約寫的，必須整份重讀。
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);
      const entries = readIndexEntries(context.dbPath, "workbee:wb-replay-1");
      expect(entries).toHaveLength(2);
      expect(entries.every((entry) => entry.project_path === "/work/beta")).toBe(true);

      // 契約版本寫回 state 之後，再跑一次就不該重讀。
      const again = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(again.files.filter((file) => file.reset || file.parsedLines > 0)).toEqual([]);
    });
  });

  test("worktree 標頭是 linked worktree 時，歸屬回主專案根目錄", async () => {
    await withTranscriptEnv("workbee-worktree-root", async (context) => {
      writeWorkbeeTranscript(context.root, "wb-worktree-1", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:30:00.000Z",
          sessionId: "wb-worktree-1",
          runId: "wb_run_t4",
          step: 1,
          role: "user",
          content: "worktree: /work/alpha-worktrees/t9\n\n請把快取鍵補上 tenant",
        },
      ]);
      createMainDatabase(join(context.home, "smilework.db"), {
        projects: [{ projectId: "proj-alpha", rootPath: "/work/alpha" }],
        worktrees: [{ projectId: "proj-alpha", path: "/work/alpha-worktrees/t9" }],
      });
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: join(context.root, "workbee-data"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "workbee:wb-worktree-1");
      expect(entries).toHaveLength(1);
      expect(entries[0]?.project_path).toBe("/work/alpha");
    });
  });
});

describe("索引邊界情況", () => {
  test("來源檔案被刪除後清掉 sessions 孤兒列，讀取回 NOT_FOUND", async () => {
    await withTranscriptEnv("deleted-source", async (context) => {
      const file = await writeClaudeJsonl(context.fakeHome, "gone.jsonl", [
        claudeUser("這份逐字稿之後會被 GC 刪掉", { sessionId: "claude-gone-1" }),
      ]);
      const env = {
        ...context.env,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "codex,opencode",
      };

      buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(countTableRows(context.dbPath, "sessions", "claude")).toBe(1);
      const before = readTranscriptSession(
        { sessionRef: "claude:claude-gone-1" },
        { env, dbPath: context.dbPath },
      );
      expect(before.ok).toBe(true);

      // 來源檔被刪除（例如 WorkBee GC 清掉舊逐字稿）後，索引不能留下沒有 entries 的 sessions 列。
      rmSync(file);
      buildTranscriptIndex({ env, dbPath: context.dbPath });

      expect(countTableRows(context.dbPath, "entries", "claude")).toBe(0);
      expect(countTableRows(context.dbPath, "sessions", "claude")).toBe(0);

      let missing: unknown;
      try {
        readTranscriptSession(
          { sessionRef: "claude:claude-gone-1" },
          { env, dbPath: context.dbPath },
        );
      } catch (error) {
        missing = error;
      }
      expect(missing).toBeInstanceOf(SmileworkError);
      expect((missing as SmileworkError).code).toBe("NOT_FOUND");
    });
  });

  test("readFromOffset 遇到 short read 時讀滿目標長度，尾端不留 NUL bytes", async () => {
    await withTranscriptEnv("short-read", async (context) => {
      const path = join(context.root, "short-read.jsonl");
      const content = '{"a":1}\n{"b":"second line"}\n';
      writeFileSync(path, content, "utf8");
      const size = statSync(path).size;

      // 模擬 readSync 一次只回 5 bytes 的 short read。
      const shortReader = (
        fd: number,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ): number => readSync(fd, buffer, offset, Math.min(length, 5), position);

      const buffer = readFromOffset(path, 0, size, shortReader);
      expect(buffer.byteLength).toBe(size);
      expect(buffer.toString("utf8")).toBe(content);
      expect(buffer.includes(0)).toBe(false);

      const partial = readFromOffset(path, 8, size, shortReader);
      expect(partial.toString("utf8")).toBe(content.slice(8));

      // size 比實際檔案長時（先遇到 EOF）只回傳讀到的位元組，不會補 NUL。
      const eof = readFromOffset(path, 0, size + 32, shortReader);
      expect(eof.byteLength).toBe(size);
      expect(eof.includes(0)).toBe(false);
    });
  });

  test("OpenCode v1 單一 part 損壞不會讓既有訊息的 turn 編號偏移", async () => {
    await withTranscriptEnv("opencode-v1-corrupt-part", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      const baseTime = Date.parse("2026-11-07T08:00:00.000Z");
      createOpencodeV1Database(dbPath, {
        session: { id: "ses_legacy_part", directory: "/work/legacy", timeUpdated: baseTime },
        messages: [
          {
            id: "msg_v1_user_1",
            role: "user",
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { role: "user" },
            parts: [
              {
                id: "part_1",
                type: "text",
                timeCreated: baseTime,
                timeUpdated: baseTime,
                data: { type: "text", text: "v1 first user message" },
              },
            ],
          },
          {
            id: "msg_v1_user_2",
            role: "user",
            timeCreated: baseTime + 1_000,
            timeUpdated: baseTime + 1_000,
            data: { role: "user" },
            parts: [
              {
                id: "part_2",
                type: "text",
                timeCreated: baseTime + 1_000,
                timeUpdated: baseTime + 1_000,
                data: { type: "text", text: "v1 second user message" },
              },
              {
                id: "part_2_bad",
                type: "text",
                timeCreated: baseTime + 1_000,
                timeUpdated: baseTime + 1_000,
                data: { type: "text", text: "will be corrupted" },
              },
            ],
          },
          {
            id: "msg_v1_user_3",
            role: "user",
            timeCreated: baseTime + 2_000,
            timeUpdated: baseTime + 2_000,
            data: { role: "user" },
            parts: [
              {
                id: "part_3",
                type: "text",
                timeCreated: baseTime + 2_000,
                timeUpdated: baseTime + 2_000,
                data: { type: "text", text: "v1 third user message" },
              },
            ],
          },
        ],
      });

      // 單一 part 寫成壞 JSON，模擬 OpenCode v1 的個別 part 損壞。
      const corrupt = new Database(dbPath);
      try {
        corrupt.query("UPDATE part SET data = ? WHERE id = ?").run("{not valid json", "part_2_bad");
      } finally {
        corrupt.close();
      }

      const env = {
        ...context.env,
        SMILEWORK_OPENCODE_DB: dbPath,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,pi,workbee",
      };

      buildTranscriptIndex({ env, dbPath: context.dbPath });
      const first = readIndexEntries(context.dbPath, "opencode:ses_legacy_part");
      expect(first.map((entry) => [entry.origin, entry.turn])).toEqual([
        ["msg_v1_user_1", 1],
        ["msg_v1_user_2", 2],
        ["msg_v1_user_3", 3],
      ]);
      expect(
        readIndexWarnings(context.dbPath).some(
          (warning) => warning.message === "OpenCode part 內容不是有效的 JSON",
        ),
      ).toBe(true);

      // 損壞的 part 之後被更新，該訊息會重讀一次；既有訊息的 turn 不能被重排。
      const touched = new Database(dbPath);
      try {
        touched.query("UPDATE part SET time_updated = ? WHERE id = ?").run(baseTime + 5_000, "part_2_bad");
        touched.query("UPDATE session SET time_updated = ? WHERE id = ?").run(
          baseTime + 5_000,
          "ses_legacy_part",
        );
      } finally {
        touched.close();
      }

      buildTranscriptIndex({ env, dbPath: context.dbPath });
      const second = readIndexEntries(context.dbPath, "opencode:ses_legacy_part");
      expect(second.map((entry) => [entry.origin, entry.turn])).toEqual([
        ["msg_v1_user_1", 1],
        ["msg_v1_user_2", 2],
        ["msg_v1_user_3", 3],
      ]);
    });
  });
});
