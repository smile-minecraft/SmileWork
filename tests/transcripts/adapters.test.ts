import { describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildTranscriptIndex } from "../../src/transcripts/indexer.ts";
import { readTranscriptSession } from "../../src/transcripts/read.ts";
import { searchTranscripts } from "../../src/transcripts/search.ts";
import {
  createOpencodeV1Database,
  createOpencodeV2Database,
  fixturePath,
  readIndexEntries,
  readIndexWarnings,
  withTranscriptEnv,
} from "./helpers.ts";

const baseTime = Date.parse("2026-11-01T12:00:00.000Z");

/** WorkBee 把 session 寫在 <workbeeDataDir>/transcripts/，測試先複製 fixture 再指定該目錄。 */
function prepareWorkbeeDataDir(root: string): string {
  const dataDir = join(root, "workbee-data");
  mkdirSync(join(dataDir, "transcripts"), { recursive: true });
  cpSync(fixturePath("workbee"), join(dataDir, "transcripts"), { recursive: true });
  return dataDir;
}

/** 依真實 WorkBee v0.4.0 逐字稿格式寫一份 session 檔，用來驗證未綁工單的 session。 */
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

describe("Claude Code adapter", () => {
  test("解析 user、assistant 與工具結果，回合從使用者訊息開始", async () => {
    await withTranscriptEnv("adapter-claude", async (context) => {
      const env = {
        ...context.env,
        SMILEWORK_CLAUDE_PROJECTS_DIR: fixturePath("claude"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "codex,opencode",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "claude:claude-fixture-1");
      expect(entries.map((entry) => entry.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "tool",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(entries.map((entry) => entry.turn)).toEqual([1, 1, 1, 1, 1, 2, 2]);
      expect(entries.every((entry) => entry.source === "claude")).toBe(true);
      expect(entries.every((entry) => entry.project_path === "/work/alpha")).toBe(true);

      const toolUse = entries[2];
      expect(toolUse?.tool_name).toBe("Read");
      expect(toolUse?.text).toContain("src/worker.ts");

      const toolResult = entries[3];
      expect(toolResult?.tool_name).toBe("Read");
      expect(toolResult?.text).toContain("結案條件");

      expect(entries[0]?.at).toBe("2026-11-01T10:00:00.000Z");
      expect(entries[1]?.text).toContain("timeout");
    });
  });

  test("讀不懂的行只記警告，仍保留前後可解析的訊息", async () => {
    await withTranscriptEnv("adapter-claude-unknown", async (context) => {
      const env = {
        ...context.env,
        SMILEWORK_CLAUDE_PROJECTS_DIR: fixturePath("claude"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "codex,opencode",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });

      const entries = readIndexEntries(context.dbPath, "claude:claude-unknown-1");
      expect(entries.map((entry) => entry.text)).toEqual([
        "unknown format still keeps this message",
        "the next valid entry",
      ]);

      const warnings = readIndexWarnings(context.dbPath);
      const messages = warnings.map((warning) => warning.message).join("\n");
      expect(messages).toContain("不是有效的 JSON 行");
      expect(messages).toContain("Claude Code 紀錄類型無法辨識：mystery");
      expect(report.warnings.length).toBeGreaterThanOrEqual(2);
    });
  });
});

describe("Codex adapter", () => {
  test("解析 rollout 的訊息、工具呼叫與工具輸出", async () => {
    await withTranscriptEnv("adapter-codex", async (context) => {
      const env = {
        ...context.env,
        SMILEWORK_CODEX_SESSIONS_DIR: fixturePath("codex"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,opencode",
      };
      buildTranscriptIndex({ env, dbPath: context.dbPath });

      const entries = readIndexEntries(context.dbPath, "codex:codex-fixture-1");
      expect(entries.map((entry) => entry.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "tool",
        "user",
        "assistant",
      ]);
      expect(entries.map((entry) => entry.turn)).toEqual([1, 1, 1, 1, 2, 2]);
      expect(entries.every((entry) => entry.project_path === "/work/beta")).toBe(true);

      const call = entries[2];
      expect(call?.tool_name).toBe("shell");
      expect(call?.text).toContain("tests/parser");

      const output = entries[3];
      expect(output?.tool_name).toBe("shell");
      expect(output?.text).toContain("parser test passed");
    });
  });
});

describe("OpenCode adapter", () => {
  test("解析 session_v2 與 session_message 的文字與工具", async () => {
    await withTranscriptEnv("adapter-opencode-v2", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      createOpencodeV2Database(
        dbPath,
        [{ id: "ses_fixture_1", directory: "/work/gamma", timeUpdated: baseTime + 5_000 }],
        [
          {
            id: "msg_user_1",
            sessionId: "ses_fixture_1",
            type: "user",
            seq: 1,
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { text: "Please inspect the queue flush behavior.", time: { created: baseTime } },
          },
          {
            id: "msg_assistant_1",
            sessionId: "ses_fixture_1",
            type: "assistant",
            seq: 2,
            timeCreated: baseTime + 1_000,
            timeUpdated: baseTime + 2_000,
            data: {
              content: [
                { type: "text", text: "The queue flush returns too early." },
                {
                  type: "tool",
                  name: "read",
                  state: {
                    input: { file_path: "src/queue.ts" },
                    content: [{ type: "text", text: "function flush() {}" }],
                    output: "old output should lose",
                  },
                },
              ],
              time: { created: baseTime + 1_000 },
            },
          },
          {
            id: "msg_user_2",
            sessionId: "ses_fixture_1",
            type: "user",
            seq: 3,
            timeCreated: baseTime + 3_000,
            timeUpdated: baseTime + 3_000,
            data: { text: "Fix the flush ordering.", time: { created: baseTime + 3_000 } },
          },
          {
            id: "msg_assistant_2",
            sessionId: "ses_fixture_1",
            type: "assistant",
            seq: 4,
            timeCreated: baseTime + 4_000,
            timeUpdated: baseTime + 4_000,
            data: {
              content: [{ type: "text", text: "Flush now waits for the queue." }],
              time: { created: baseTime + 4_000 },
            },
          },
        ],
      );

      const env = {
        ...context.env,
        SMILEWORK_OPENCODE_DB: dbPath,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.opencode.changedMessages).toBe(4);

      const entries = readIndexEntries(context.dbPath, "opencode:ses_fixture_1");
      expect(entries.map((entry) => entry.role)).toEqual([
        "user",
        "assistant",
        "tool",
        "user",
        "assistant",
      ]);
      expect(entries.map((entry) => entry.turn)).toEqual([1, 1, 1, 2, 2]);
      expect(entries.every((entry) => entry.project_path === "/work/gamma")).toBe(true);
      expect(entries[0]?.at).toBe("2026-11-01T12:00:00.000Z");
      expect(entries[2]?.tool_name).toBe("read");
      expect(entries[2]?.text).toContain("function flush()");
      expect(entries[2]?.text).not.toContain("old output should lose");

      const searched = searchTranscripts(
        { query: "function flush" },
        { env, dbPath: context.dbPath, autoIndex: false },
      );
      expect(searched.ok).toBe(true);
      if (!searched.ok) return;
      const hits = (searched.data as { results: { toolName?: string; text: string }[] }).results;
      expect(hits).toHaveLength(1);
      expect(hits[0]?.toolName).toBe("read");
      expect(hits[0]?.text.replace(/\[|\]/g, "")).toContain("function flush");

      const read = readTranscriptSession(
        { sessionRef: "opencode:ses_fixture_1" },
        { env, dbPath: context.dbPath },
      );
      expect(read.ok).toBe(true);
      if (!read.ok) return;
      const readEntries = (read.data as { entries: { text: string; toolName?: string }[] }).entries;
      expect(readEntries.some((entry) => entry.text.includes("function flush()"))).toBe(true);
    });
  });

  test("session_v2 的舊 state.output 格式仍可解析", async () => {
    await withTranscriptEnv("adapter-opencode-output", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      createOpencodeV2Database(
        dbPath,
        [{ id: "ses_output", directory: "/work/gamma", timeUpdated: baseTime + 2_000 }],
        [
          {
            id: "msg_output_user",
            sessionId: "ses_output",
            type: "user",
            seq: 1,
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { text: "Run the old tool output.", time: { created: baseTime } },
          },
          {
            id: "msg_output_assistant",
            sessionId: "ses_output",
            type: "assistant",
            seq: 2,
            timeCreated: baseTime + 1_000,
            timeUpdated: baseTime + 2_000,
            data: {
              content: [
                {
                  type: "tool",
                  name: "bash",
                  state: {
                    input: { command: "pwd" },
                    output: "legacy output marker",
                  },
                },
              ],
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

      const entries = readIndexEntries(context.dbPath, "opencode:ses_output");
      expect(entries.map((entry) => entry.text)).toContain("legacy output marker");
    });
  });

  test("相容舊版 session/message/part 資料表", async () => {
    await withTranscriptEnv("adapter-opencode-v1", async (context) => {
      const dbPath = join(context.xdgDataHome, "opencode", "opencode.db");
      createOpencodeV1Database(dbPath, {
        session: { id: "ses_legacy_1", directory: "/work/legacy", timeUpdated: baseTime + 2_000 },
        messages: [
          {
            id: "msg_legacy_user",
            role: "user",
            timeCreated: baseTime,
            timeUpdated: baseTime,
            data: { role: "user", time: { created: baseTime } },
            parts: [
              {
                id: "part_user_text",
                type: "text",
                timeCreated: baseTime,
                timeUpdated: baseTime,
                data: { type: "text", text: "Legacy user message." },
              },
            ],
          },
          {
            id: "msg_legacy_assistant",
            role: "assistant",
            timeCreated: baseTime + 1_000,
            timeUpdated: baseTime + 2_000,
            data: { role: "assistant", time: { created: baseTime + 1_000 } },
            parts: [
              {
                id: "part_assistant_text",
                type: "text",
                timeCreated: baseTime + 1_000,
                timeUpdated: baseTime + 1_000,
                data: { type: "text", text: "Legacy assistant message." },
              },
              {
                id: "part_assistant_tool",
                type: "tool",
                timeCreated: baseTime + 2_000,
                timeUpdated: baseTime + 2_000,
                data: {
                  type: "tool",
                  tool: "bash",
                  state: { input: { command: "ls" }, output: "file.txt" },
                },
              },
            ],
          },
        ],
      });

      const env = {
        ...context.env,
        SMILEWORK_OPENCODE_DB: dbPath,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex",
      };
      buildTranscriptIndex({ env, dbPath: context.dbPath });

      const entries = readIndexEntries(context.dbPath, "opencode:ses_legacy_1");
      expect(entries.map((entry) => entry.text)).toEqual([
        "Legacy user message.",
        "Legacy assistant message.",
        "file.txt",
      ]);
      expect(entries.map((entry) => entry.role)).toEqual(["user", "assistant", "tool"]);
      expect(entries[2]?.tool_name).toBe("bash");
    });
  });
});

describe("Pi adapter", () => {
  test("解析 session、訊息、toolCall 與 toolResult，並保留 cwd", async () => {
    await withTranscriptEnv("adapter-pi", async (context) => {
      const env = {
        ...context.env,
        SMILEWORK_PI_SESSIONS_DIR: fixturePath("pi"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "pi:pi-fixture-1");
      expect(entries.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "tool", "assistant"]);
      expect(entries.map((entry) => entry.turn)).toEqual([1, 1, 1, 1, 1]);
      expect(entries.every((entry) => entry.source === "pi")).toBe(true);
      expect(entries.every((entry) => entry.project_path === "/work/pi")).toBe(true);
      expect(entries[0]?.text).toBe("請檢查 Pi 的紀錄");
      expect(entries[2]?.tool_name).toBe("read");
      expect(entries[2]?.text).toContain("README.md");
      expect(entries[3]?.tool_name).toBe("read");
      expect(entries[3]?.text).toBe("hello pi");
    });
  });
});

describe("WorkBee adapter", () => {
  test("解析 transcript JSONL v1 的角色、工具與時間，並保留工單資訊", async () => {
    await withTranscriptEnv("adapter-workbee", async (context) => {
      const dataDir = prepareWorkbeeDataDir(context.root);
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: dataDir,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "workbee:wb-session-1");
      expect(entries.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(entries.map((entry) => entry.turn)).toEqual([1, 1, 1, 1]);
      expect(entries.every((entry) => entry.source === "workbee")).toBe(true);
      expect(entries[0]?.at).toBe("2026-11-05T09:00:00.000Z");
      expect(entries[2]?.tool_name).toBe("read");
      expect(entries[2]?.text).toContain("cache key ignores tenant id");
      expect(entries[0]?.text).toContain("多租戶快取失效");
      // runId／workId／step 沒有獨立欄位，改用可搜尋的前置標記保留。
      expect(entries[0]?.text).toContain(
        "[work=work-alpha-1 run=wb_run_1 step=1]",
      );
    });
  });

  test("畸形行與非 v1 契約只記警告，同一檔案其他訊息仍會索引", async () => {
    await withTranscriptEnv("adapter-workbee-broken", async (context) => {
      const dataDir = prepareWorkbeeDataDir(context.root);
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: dataDir,
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "workbee:wb-session-2");
      expect(entries.map((entry) => entry.text)).toContain(
        "[work=work-beta-1 run=wb_run_2 step=3] 壞行之後仍然繼續索引",
      );
      expect(entries).toHaveLength(2);
      expect(entries.some((entry) => entry.text.includes("v2 契約的內容應該被跳過"))).toBe(false);

      const warnings = readIndexWarnings(context.dbPath);
      const messages = warnings.map((warning) => warning.message).join("\n");
      expect(messages).toContain("不是有效的 JSON 行");
      expect(messages).toContain("WorkBee transcript schemaVersion 不支援：2");
      expect(report.warnings.some((warning) => warning.source === "workbee")).toBe(true);
    });
  });

  test("沒有 workId 與 null toolName 的 v0.4.0 紀錄照樣索引，不再整行丟棄", async () => {
    await withTranscriptEnv("adapter-workbee-v04", async (context) => {
      writeWorkbeeTranscript(context.root, "wb-acp-session", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T08:00:00.000Z",
          sessionId: "wb-acp-session",
          runId: "wb_run_9",
          step: 1,
          role: "user",
          content: "沒有綁工單的 ACP session",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-06T08:00:01.000Z",
          sessionId: "wb-acp-session",
          runId: "wb_run_9",
          workId: null,
          step: 2,
          role: "assistant",
          content: "先讀設定檔再動手",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-06T08:00:02.000Z",
          sessionId: "wb-acp-session",
          runId: "wb_run_9",
          step: 3,
          role: "tool",
          toolName: null,
          content: "package.json: scripts",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-06T08:00:03.000Z",
          sessionId: "wb-acp-session",
          runId: "wb_run_9",
          workId: "work-gamma-1",
          step: 4,
          role: "assistant",
          toolName: "edit",
          content: "已補上設定",
        },
      ]);
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: join(context.root, "workbee-data"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);
      expect(readIndexWarnings(context.dbPath)).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "workbee:wb-acp-session");
      expect(entries.map((entry) => entry.role)).toEqual(["user", "assistant", "tool", "assistant"]);
      expect(entries.map((entry) => entry.turn)).toEqual([1, 1, 1, 1]);
      // 沒有 workId 時只剩 run 與 step，訊息本體仍然留得下來。
      expect(entries[0]?.text).toBe("[run=wb_run_9 step=1] 沒有綁工單的 ACP session");
      expect(entries[1]?.text).toBe("[run=wb_run_9 step=2] 先讀設定檔再動手");
      expect(entries[2]?.tool_name).toBeNull();
      expect(entries[2]?.text).toContain("package.json: scripts");
      expect(entries[3]?.text).toBe("[work=work-gamma-1 run=wb_run_9 step=4] 已補上設定");
      expect(entries[3]?.tool_name).toBe("edit");
    });
  });

  test("user 訊息首部的 worktree 標頭會寫成 projectPath", async () => {
    await withTranscriptEnv("adapter-workbee-worktree", async (context) => {
      writeWorkbeeTranscript(context.root, "wb-worktree-session", [
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:00:00.000Z",
          sessionId: "wb-worktree-session",
          runId: "wb_run_10",
          step: 1,
          role: "user",
          content: "worktree: /work/beta\nbranch: fix/cache\n\n請把快取失效修掉",
        },
        {
          schemaVersion: 1,
          ts: "2026-11-06T09:00:01.000Z",
          sessionId: "wb-worktree-session",
          runId: "wb_run_10",
          step: 2,
          role: "assistant",
          content: "worktree: /work/other 不是標頭，不該改動專案歸屬",
        },
      ]);
      const env = {
        ...context.env,
        SMILEWORK_WORKBEE_DATA_DIR: join(context.root, "workbee-data"),
        SMILEWORK_TRANSCRIPTS_DISABLED_SOURCES: "claude,codex,opencode,pi",
      };
      const report = buildTranscriptIndex({ env, dbPath: context.dbPath });
      expect(report.errors).toEqual([]);

      const entries = readIndexEntries(context.dbPath, "workbee:wb-worktree-session");
      expect(entries).toHaveLength(2);
      expect(entries.every((entry) => entry.project_path === "/work/beta")).toBe(true);
    });
  });
});
