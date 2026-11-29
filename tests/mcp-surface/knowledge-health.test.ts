import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/db/index.ts";
import { withTempHome } from "../helpers/temp.ts";
import { callToolJson, createSurfaceEnv, startSurfaceServer } from "./helpers.ts";

const DAY_MS = 86_400_000;

function daysAgo(days: number): string {
  return new Date(Date.now() - days * DAY_MS).toISOString();
}

interface WorkPayload {
  work: { id: string };
}

interface KnowledgeHealthPayload {
  staleCount: number;
  ineffectiveCount: number;
  staleCandidates: Array<{ knowledgeId: string }>;
  ineffectiveCandidates: Array<{ knowledgeId: string; workIds: string[] }>;
}

interface PromptText {
  messages: Array<{ content: { type: string; text?: string } }>;
}

function promptText(result: PromptText): string {
  const content = result.messages[0]?.content;
  if (content?.type !== "text" || typeof content.text !== "string") {
    throw new Error("prompt 沒有回傳文字訊息。");
  }
  return content.text;
}

describe("知識命中追蹤的 MCP 介面", () => {
  test("work_get 命中、status 摘要與 consolidate 候選端到端一致", async () => {
    await withTempHome("mcp-surface-knowledge-health", async (home, root) => {
      const prepared = await createSurfaceEnv({ root, home, profile: "full" });
      const server = await startSurfaceServer(prepared.env);
      try {
        await callToolJson(server.client, "knowledge_write", {
          kind: "memory",
          layer: "project",
          knowledgeId: "surface-stale",
          type: "decision",
          title: "久未命中的決策",
          description: "只寫在知識庫、沒有進入任何 brief。",
          scopePaths: ["docs/**"],
          content: "# 久未命中的決策\n\n只寫在知識庫、沒有進入任何 brief。\n",
        });
        await callToolJson(server.client, "knowledge_write", {
          kind: "memory",
          layer: "project",
          knowledgeId: "surface-rule",
          type: "pitfall",
          title: "反覆違反的介面規則",
          description: "帶入工作後仍被審查退回。",
          scopePaths: ["src/tools/**"],
          content: "# 反覆違反的介面規則\n\n帶入工作後仍被審查退回。\n",
        });

        const work = (
          await callToolJson(server.client, "work_create", {
            title: "介面測試工作",
            scopePaths: ["src/tools/work/get.ts"],
            risk: "low",
          })
        ).data as unknown as WorkPayload;

        const detail = await callToolJson(server.client, "work_get", {
          id: work.work.id,
          format: "full",
        });
        const related = detail.data.relatedKnowledge;
        expect(Array.isArray(related)).toBe(true);
        expect((related as Array<{ knowledgeId: string }>).map((item) => item.knowledgeId)).toEqual(
          ["surface-rule"],
        );

        // 讓命中時間落在過去，訊號才算「命中之後」；順便把未被命中的知識調成舊條目。
        const db = openDatabase({ env: prepared.env });
        try {
          db.query(
            "UPDATE usage_events SET created_at = ? WHERE action = 'brief_hit' AND knowledge_id = ?",
          ).run(daysAgo(2), "surface-rule");
          db.query("UPDATE knowledge_entries SET created_at = ? WHERE knowledge_id = ?").run(
            daysAgo(45),
            "surface-stale",
          );
        } finally {
          db.close();
        }

        await callToolJson(server.client, "signal_note", {
          kind: "lesson",
          content: "同一條規則又違反了一次。",
          workItemId: work.work.id,
        });

        const status = await callToolJson(server.client, "status", {});
        const health = status.data.knowledgeHealth as KnowledgeHealthPayload | null;
        expect(health).not.toBeNull();
        expect(health).toMatchObject({ staleCount: 1, ineffectiveCount: 1 });
        expect(health?.staleCandidates.map((item) => item.knowledgeId)).toContain("surface-stale");
        expect(
          health?.ineffectiveCandidates.find((item) => item.knowledgeId === "surface-rule")?.workIds,
        ).toEqual([work.work.id]);
        expect(status.summary).toContain("知識健康");
        expect(status.summary).toContain("1 筆過時知識候選");
        expect(status.summary).toContain("1 筆低效規則候選");

        const prompt = await server.client.getPrompt({
          name: "consolidate",
          arguments: { scope: "project" },
        });
        const text = promptText(prompt as unknown as PromptText);
        expect(text).toContain("待退役的過時知識");
        expect(text).toContain("surface-stale");
        expect(text).toContain("低效規則");
        expect(text).toContain("surface-rule");
        expect(text).toContain("不要自動退役");

        const listed = await server.client.listTools();
        expect(listed.tools).toHaveLength(21);
      } finally {
        await server.close();
      }
    });
  }, 30_000);
});
