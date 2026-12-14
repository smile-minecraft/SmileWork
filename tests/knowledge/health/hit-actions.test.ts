import { describe, expect, test } from "bun:test";
import { computeKnowledgeHealth } from "../../../src/knowledge/health.ts";
import { withKnowledgeFixture } from "../read/helpers.ts";
import { healthOf, insertUsageEvent, seedScopedKnowledge, withHealthDatabase } from "./helpers.ts";

const DAY_MS = 86_400_000;

function at(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

describe("命中次數只算真正的命中事件", () => {
  test("promote 與 retire 的使用事件不算命中", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "action-filter" });
      insertUsageEvent(fixture, {
        knowledgeId: "action-filter",
        action: "promote",
        createdAt: at(-3 * DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "action-filter",
        action: "retire",
        createdAt: at(-2 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.usage).toEqual([
        expect.objectContaining({ knowledgeId: "action-filter", hitCount: 0, lastHitAt: null }),
      ]);
    });
  });

  test("read 與 brief_hit 都算命中，lastHitAt 只看命中事件", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "action-filter" });
      const briefHitAt = at(-2 * DAY_MS);
      insertUsageEvent(fixture, {
        knowledgeId: "action-filter",
        action: "retire",
        createdAt: at(-DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "action-filter",
        action: "read",
        createdAt: at(-3 * DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "action-filter",
        action: "brief_hit",
        details: { workId: "work-hit" },
        createdAt: briefHitAt,
      });

      const report = healthOf(fixture);

      expect(report.usage).toEqual([
        expect.objectContaining({
          knowledgeId: "action-filter",
          hitCount: 2,
          lastHitAt: briefHitAt,
        }),
      ]);
    });
  });

  test("沒有專案情境時仍計入全域知識的 brief_hit", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "global-brief", layer: "global" });
      insertUsageEvent(fixture, {
        knowledgeId: "global-brief",
        layer: "global",
        projectId: fixture.project.projectId,
        action: "brief_hit",
        details: { workId: "work-project" },
        createdAt: at(-2 * DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "global-brief",
        layer: "global",
        projectId: null,
        action: "brief_hit",
        details: { workId: "work-legacy" },
        createdAt: at(-3 * DAY_MS),
      });

      const report = withHealthDatabase(fixture, (db) =>
        computeKnowledgeHealth(db, null, { scope: "global" }),
      );

      expect(report.projectId).toBeNull();
      expect(report.usage).toEqual([
        expect.objectContaining({ knowledgeId: "global-brief", hitCount: 2 }),
      ]);
    });
  });
});
