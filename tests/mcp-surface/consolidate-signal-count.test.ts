import { describe, expect, test } from "bun:test";
import type { Client } from "@modelcontextprotocol/client";
import type { GetPromptResult } from "@modelcontextprotocol/server";
import { callToolJson, createSurfaceEnv, startSurfaceServer } from "./helpers.ts";
import { withTempHome } from "../helpers/temp.ts";

interface SignalListPayload {
  signals: Array<{ signalId: string }>;
  total: number;
}

function messageText(result: GetPromptResult): string {
  const content = result.messages[0]?.content;
  if (content === undefined || content.type !== "text") {
    throw new Error("prompt 沒有回傳文字訊息。");
  }
  return content.text;
}

async function unconsumedSignals(client: Client): Promise<SignalListPayload> {
  const listed = await callToolJson(client, "signal_list", { status: "new", limit: 50 });
  return listed.data as unknown as SignalListPayload;
}

/** 從 consolidate 提示取出它宣告的未處理訊號數量。 */
async function promptSignalCount(client: Client): Promise<number> {
  const prompt = await client.getPrompt({
    name: "consolidate",
    arguments: { scope: "project" },
  });
  const matched = messageText(prompt).match(/目前有 (\d+) 筆未處理訊號/);
  if (matched === null) throw new Error("consolidate 提示沒有帶出未處理訊號數量。");
  return Number(matched[1]);
}

describe("consolidate 提示的未處理訊號計數", () => {
  test("與 signal_list 的 status=new 一致，且隨標記 consumed 下降", async () => {
    await withTempHome("mcp-surface-consolidate-count", async (home, root) => {
      const prepared = await createSurfaceEnv({ root, home, profile: "curator" });
      const server = await startSurfaceServer(prepared.env);
      try {
        for (const index of [1, 2, 3]) {
          await callToolJson(server.client, "signal_note", {
            kind: "lesson",
            content: `整理測試訊號 ${index}`,
          });
        }

        const initial = await unconsumedSignals(server.client);
        expect(initial.total).toBe(3);
        expect(await promptSignalCount(server.client)).toBe(initial.total);

        const consumedId = initial.signals[0]!.signalId;
        await callToolJson(server.client, "signal_mark", {
          ids: [consumedId],
          status: "consumed",
          reason: "整理測試",
        });

        const afterConsume = await unconsumedSignals(server.client);
        expect(afterConsume.total).toBe(2);
        expect(await promptSignalCount(server.client)).toBe(afterConsume.total);

        const dismissedId = afterConsume.signals[0]!.signalId;
        await callToolJson(server.client, "signal_mark", {
          ids: [dismissedId],
          status: "dismissed",
          reason: "整理測試",
        });

        const afterDismiss = await unconsumedSignals(server.client);
        expect(afterDismiss.total).toBe(1);
        expect(await promptSignalCount(server.client)).toBe(afterDismiss.total);
      } finally {
        await server.close();
      }
    });
  }, 30_000);
});
