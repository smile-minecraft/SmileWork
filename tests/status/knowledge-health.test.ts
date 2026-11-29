import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runTool } from "../../src/mcp/result.ts";
import { inspectStatus } from "../../src/status/index.ts";
import { tool as statusTool } from "../../src/tools/status/status.ts";
import {
  insertSignal,
  insertUsageEvent,
  seedScopedKnowledge,
  setKnowledgeCreatedAt,
} from "../knowledge/health/helpers.ts";
import { withKnowledgeFixture } from "../knowledge/read/helpers.ts";

const DAY_MS = 86_400_000;

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

interface StatusPayload {
  ok: boolean;
  summary: string;
  data: Record<string, unknown>;
}

const ENV_KEYS = [
  "HOME",
  "SMILEWORK_HOME",
  "SMILEWORK_PROJECT",
  "SMILEWORK_ACTOR",
  "SMILEWORK_MODEL",
  "SMILEWORK_PROFILE",
] as const;

/**
 * status 工具本身依程序環境解析專案與資料庫（和 CLI 共用 inspectStatus），
 * 測試期間暫時覆寫 process.env 與 cwd，結束後還原。
 */
async function withProcessEnv<T>(env: NodeJS.ProcessEnv, cwd: string, run: () => Promise<T>): Promise<T> {
  const snapshot = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  const previousCwd = process.cwd();
  try {
    for (const key of ENV_KEYS) {
      const value = env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.chdir(cwd);
    return await run();
  } finally {
    process.chdir(previousCwd);
    for (const [key, value] of snapshot) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function callStatus(): Promise<StatusPayload> {
  const result = await runTool(statusTool, {});
  const block = result.content[0];
  return JSON.parse(block?.type === "text" ? block.text : "{}") as StatusPayload;
}

describe("status 的知識健康摘要", () => {
  test("回傳過時與低效候選的計數與清單", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "old-knowledge", title: "過時決策" });
      setKnowledgeCreatedAt(fixture, "old-knowledge", daysAgo(45));
      seedScopedKnowledge(fixture, {
        knowledgeId: "leaky-rule",
        type: "pitfall",
        title: "反覆違反的規則",
      });
      insertUsageEvent(fixture, {
        knowledgeId: "leaky-rule",
        action: "brief_hit",
        details: { workId: "work-a", knowledgeType: "pitfall" },
        createdAt: daysAgo(2),
      });
      insertSignal(fixture, { workId: "work-a", createdAt: daysAgo(1) });

      const report = inspectStatus({ env: fixture.env, cwd: fixture.repo });

      expect(report.knowledgeHealth).not.toBeNull();
      expect(report.knowledgeHealth).toMatchObject({
        staleAfterDays: 30,
        activeCount: 2,
        staleCount: 1,
        ineffectiveCount: 1,
      });
      expect(report.knowledgeHealth?.staleCandidates[0]).toMatchObject({
        knowledgeId: "old-knowledge",
        title: "過時決策",
      });
      expect(report.knowledgeHealth?.ineffectiveCandidates[0]).toMatchObject({
        knowledgeId: "leaky-rule",
        workIds: ["work-a"],
      });
    });
  });

  test("候選清單最多五筆，計數反映全部", async () => {
    await withKnowledgeFixture(async (fixture) => {
      for (let index = 0; index < 6; index += 1) {
        seedScopedKnowledge(fixture, { knowledgeId: `old-${index}` });
        setKnowledgeCreatedAt(fixture, `old-${index}`, daysAgo(60));
      }

      const report = inspectStatus({ env: fixture.env, cwd: fixture.repo });

      expect(report.knowledgeHealth?.staleCount).toBe(6);
      expect(report.knowledgeHealth?.staleCandidates).toHaveLength(5);
    });
  });

  test("status 摘要在有候選時簡短提及知識健康", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "old-mentioned" });
      setKnowledgeCreatedAt(fixture, "old-mentioned", daysAgo(45));

      const payload = await withProcessEnv(fixture.env, fixture.repo, callStatus);

      expect(payload.ok).toBe(true);
      expect(payload.summary).toContain("知識健康");
      expect(payload.summary).toContain("1 筆過時知識候選");
      expect(payload.data.knowledgeHealth).toMatchObject({ staleCount: 1 });
    });
  });

  test("沒有候選時摘要不提知識健康，摘要仍保持精簡", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "fresh-only" });

      const payload = await withProcessEnv(fixture.env, fixture.repo, callStatus);

      expect(payload.ok).toBe(true);
      expect(payload.summary).not.toContain("知識健康");
      expect(payload.data.knowledgeHealth).toMatchObject({
        staleCount: 0,
        ineffectiveCount: 0,
      });
    });
  });

  test("資料庫不存在時 knowledgeHealth 為 null，也不建立資料庫", async () => {
    await withKnowledgeFixture(async (fixture) => {
      const emptyHome = join(fixture.root, "empty-home", ".smilework");

      const report = inspectStatus({
        env: { ...fixture.env, SMILEWORK_HOME: emptyHome },
        cwd: fixture.repo,
      });

      expect(report.database.status).toBe("missing");
      expect(report.knowledgeHealth).toBeNull();
      expect(existsSync(join(emptyHome, "smilework.db"))).toBe(false);
    });
  });

  test("專案無法解析時 knowledgeHealth 為 null", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "unresolved-project" });

      const report = inspectStatus({
        env: { ...fixture.env, SMILEWORK_PROJECT: join(fixture.root, "missing-repo") },
        cwd: fixture.repo,
      });

      expect(report.project.status).toBe("unresolved");
      expect(report.knowledgeHealth).toBeNull();
    });
  });

  test("損壞的 usage details 只留警告，不讓 status 失敗", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "corrupt-details" });
      insertUsageEvent(fixture, {
        knowledgeId: "corrupt-details",
        action: "brief_hit",
        rawDetails: "{not-json",
        createdAt: daysAgo(1),
      });

      const report = inspectStatus({ env: fixture.env, cwd: fixture.repo });

      expect(report.knowledgeHealth).toBeNull();
      expect(report.warnings.some((warning) => warning.includes("知識健康"))).toBe(true);
    });
  });
});
