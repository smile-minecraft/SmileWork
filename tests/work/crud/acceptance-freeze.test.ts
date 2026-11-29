import { describe, expect, test } from "bun:test";
import { expectFail, expectOk, withWorkTools, type WorkTestContext } from "./helpers.ts";

interface WorkSummary {
  id: string;
  version: number;
  status: string;
  acceptance: string[];
}

async function createWork(
  context: WorkTestContext,
  input: Record<string, unknown> = {},
): Promise<WorkSummary> {
  const work = expectOk(
    await context.call("work_create", {
      title: "規格凍結",
      risk: "low",
      acceptance: ["第一條", "第二條"],
      ...input,
    }),
  ).data.work;
  return work as WorkSummary;
}

describe("開工後的驗收規格凍結", () => {
  test("open 狀態可以自由調整驗收條件", async () => {
    await withWorkTools(async (context) => {
      const work = await createWork(context);
      const updated = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          acceptance: ["第一條", "第二條", "補上一條"],
        }),
      ).data.work;
      expect(updated.acceptance).toEqual(["第一條", "第二條", "補上一條"]);
    });
  });

  test("in_progress 之後改驗收條件沒有 acceptance-change ruling 會被拒絕", async () => {
    await withWorkTools(async (context) => {
      const work = await createWork(context);
      const started = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "in_progress",
        }),
      ).data.work;

      const rejected = expectFail(
        await context.call("work_update", {
          id: started.id,
          expectedVersion: started.version,
          acceptance: ["第一條"],
        }),
      );
      expect(rejected.code).toBe("ACCEPTANCE_FROZEN");
      expect(rejected.nextAction).toContain("acceptance-change");
      expect(rejected.data).toMatchObject({
        workId: started.id,
        status: "in_progress",
        acceptanceBefore: ["第一條", "第二條"],
        acceptanceAfter: ["第一條"],
      });

      const unchanged = expectOk(
        await context.call("work_get", { id: started.id }),
      ).data.work;
      expect(unchanged.acceptance).toEqual(["第一條", "第二條"]);
      expect(unchanged.version).toBe(started.version);
    });
  });

  test("blocked 與 review 狀態一樣凍結", async () => {
    await withWorkTools(async (context) => {
      const work = await createWork(context);
      const blocked = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "blocked",
        }),
      ).data.work;
      expect(
        expectFail(
          await context.call("work_update", {
            id: blocked.id,
            expectedVersion: blocked.version,
            acceptance: ["換一條"],
          }),
        ).code,
      ).toBe("ACCEPTANCE_FROZEN");

      const back = expectOk(
        await context.call("work_update", {
          id: blocked.id,
          expectedVersion: blocked.version,
          status: "in_progress",
        }),
      ).data.work;
      const review = expectOk(
        await context.call("work_update", {
          id: back.id,
          expectedVersion: back.version,
          status: "review",
        }),
      ).data.work;
      expect(review.status).toBe("review");
      expect(
        expectFail(
          await context.call("work_update", {
            id: review.id,
            expectedVersion: review.version,
            acceptance: ["換一條"],
          }),
        ).code,
      ).toBe("ACCEPTANCE_FROZEN");
    });
  });

  test("附上 acceptance-change ruling 後放行，並留下變更前後與 ruling 的稽核事件", async () => {
    await withWorkTools(async (context) => {
      const work = await createWork(context);
      const started = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "in_progress",
        }),
      ).data.work;

      const updated = expectOk(
        await context.call("work_update", {
          id: started.id,
          expectedVersion: started.version,
          acceptance: ["第一條", "第二條（補充範圍）"],
          evidence: [
            {
              kind: "ruling",
              summary: "驗收條件調整",
              details: {
                decision: "acceptance-change：第二條補上邊界條件",
                rationale: "實作時發現原規格漏列邊界情境",
                costIfWrong: "多花一輪驗證時間",
              },
            },
          ],
        }),
      ).data.work;
      expect(updated.acceptance).toEqual(["第一條", "第二條（補充範圍）"]);

      const db = context.openDb();
      try {
        const row = db
          .query<
            { kind: string; details: string | null; summary: string | null },
            [string]
          >(
            `SELECT kind, details, summary FROM events
             WHERE work_id = ? AND kind = 'acceptance_changed'`,
          )
          .get(started.id);
        expect(row).toBeTruthy();
        const details = JSON.parse(row?.details ?? "{}") as Record<string, unknown>;
        expect(details).toMatchObject({
          before: ["第一條", "第二條"],
          after: ["第一條", "第二條（補充範圍）"],
          status: "in_progress",
          ruling: {
            decision: "acceptance-change：第二條補上邊界條件",
            rationale: "實作時發現原規格漏列邊界情境",
          },
        });
      } finally {
        db.close();
      }
    });
  });

  test("只改其他欄位或重送相同內容不會觸發凍結", async () => {
    await withWorkTools(async (context) => {
      const work = await createWork(context);
      const started = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "in_progress",
          title: "規格凍結（施工中）",
        }),
      ).data.work;

      const renamed = expectOk(
        await context.call("work_update", {
          id: started.id,
          expectedVersion: started.version,
          title: "規格凍結（改名）",
        }),
      ).data.work;
      expect(renamed.title).toBe("規格凍結（改名）");

      const resubmitted = expectOk(
        await context.call("work_update", {
          id: renamed.id,
          expectedVersion: renamed.version,
          acceptance: ["第一條", "第二條"],
        }),
      ).data.work;
      expect(resubmitted.acceptance).toEqual(["第一條", "第二條"]);
    });
  });

  test("同一筆呼叫可以同時送審與調整驗收條件（附 ruling）", async () => {
    await withWorkTools(async (context) => {
      const work = await createWork(context);
      const started = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "in_progress",
        }),
      ).data.work;

      const rejected = expectFail(
        await context.call("work_update", {
          id: started.id,
          expectedVersion: started.version,
          status: "review",
          acceptance: ["第一條"],
        }),
      );
      expect(rejected.code).toBe("ACCEPTANCE_FROZEN");

      const submitted = expectOk(
        await context.call("work_update", {
          id: started.id,
          expectedVersion: started.version,
          status: "review",
          acceptance: ["第一條"],
          evidence: [
            {
              kind: "ruling",
              summary: "縮減驗收範圍",
              details: {
                decision: "acceptance-change：第二條移到後續工作",
                rationale: "範圍過大，先交付第一條",
              },
            },
          ],
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review", acceptance: ["第一條"] });
    });
  });
});
