import { describe, expect, test } from "bun:test";
import { createKnowledgeEntry } from "../../../src/knowledge/store.ts";
import { DEFAULT_STALE_AFTER_DAYS } from "../../../src/knowledge/health.ts";
import { SmileworkError } from "../../../src/shared/errors.ts";
import { insertTestProject } from "../../helpers/db.ts";
import type { KnowledgeFixture } from "../read/helpers.ts";
import { withKnowledgeFixture } from "../read/helpers.ts";
import {
  healthOf,
  insertReviewedEvent,
  insertSignal,
  insertUsageEvent,
  seedScopedKnowledge,
  withHealthDatabase,
} from "./helpers.ts";

const DAY_MS = 86_400_000;

function at(offsetMs: number): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function laterDays(days: number): Date {
  return new Date(Date.now() + days * DAY_MS);
}

function seedDecision(fixture: KnowledgeFixture) {
  return seedScopedKnowledge(fixture, {
    knowledgeId: "ineffective-decision",
    type: "decision",
    title: "容易再犯的規則",
  });
}

describe("知識命中與過時統計", () => {
  test("新建立的知識不算過時，命中次數為零", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "fresh-decision" });

      const report = healthOf(fixture);

      expect(report.staleAfterDays).toBe(DEFAULT_STALE_AFTER_DAYS);
      expect(report.activeCount).toBe(1);
      expect(report.staleCount).toBe(0);
      expect(report.staleCandidates).toEqual([]);
      expect(report.ineffectiveCount).toBe(0);
      expect(report.usage).toEqual([
        expect.objectContaining({
          knowledgeId: "fresh-decision",
          layer: "project",
          type: "decision",
          hitCount: 0,
          lastHitAt: null,
        }),
      ]);
    });
  });

  test("超過門檻天數未命中的知識列為過時候選", async () => {
    await withKnowledgeFixture(async (fixture) => {
      const entry = seedScopedKnowledge(fixture, {
        knowledgeId: "old-decision",
        title: "舊決策",
      });

      const report = healthOf(fixture, {
        now: laterDays(31),
      });

      expect(report.staleCount).toBe(1);
      expect(report.staleCandidates).toHaveLength(1);
      expect(report.staleCandidates[0]).toMatchObject({
        knowledgeId: "old-decision",
        layer: "project",
        type: "decision",
        title: "舊決策",
        hitCount: 0,
        lastHitAt: null,
        lastActivityAt: entry.createdAt,
        ageDays: 31,
      });
    });
  });

  test("門檻邊界不算過時", async () => {
    await withKnowledgeFixture(async (fixture) => {
      const entry = seedScopedKnowledge(fixture, { knowledgeId: "boundary-decision" });
      const exactlyThirtyDays = new Date(Date.parse(entry.createdAt) + 30 * DAY_MS);

      const report = healthOf(fixture, {
        now: exactlyThirtyDays,
      });

      expect(report.staleCount).toBe(0);
    });
  });

  test("近期有命中的舊知識不算過時，且命中次數包含 read 與 brief_hit", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "recent-decision" });
      insertUsageEvent(fixture, {
        knowledgeId: "recent-decision",
        action: "read",
        createdAt: at(-20 * DAY_MS),
      });
      const hitAt = at(-5 * DAY_MS);
      insertUsageEvent(fixture, {
        knowledgeId: "recent-decision",
        action: "brief_hit",
        details: { workId: "work-recent", knowledgeType: "decision" },
        createdAt: hitAt,
      });

      const report = healthOf(fixture);

      expect(report.staleCount).toBe(0);
      expect(report.usage[0]).toMatchObject({ hitCount: 2, lastHitAt: hitAt });
    });
  });

  test("過時門檻可用選項覆寫", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "short-threshold" });
      insertUsageEvent(fixture, {
        knowledgeId: "short-threshold",
        action: "brief_hit",
        details: { workId: "work-1", knowledgeType: "decision" },
        createdAt: at(-5 * DAY_MS),
      });

      const report = healthOf(fixture, {
        staleAfterDays: 3,
      });

      expect(report.staleAfterDays).toBe(3);
      expect(report.staleCount).toBe(1);
      expect(report.staleCandidates[0]).toMatchObject({
        knowledgeId: "short-threshold",
        hitCount: 1,
        ageDays: 5,
      });
    });
  });

  test("已退役的知識不列入統計", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "retired-decision", status: "retired" });
      seedScopedKnowledge(fixture, { knowledgeId: "visible-global", layer: "global" });

      const report = healthOf(fixture);

      expect(report.activeCount).toBe(1);
      expect(report.staleCount).toBe(0);
      expect(report.usage.map((row) => row.knowledgeId)).toEqual(["visible-global"]);
    });
  });

  test("global 層的舊讀取事件也計入命中", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "global-hit", layer: "global" });
      insertUsageEvent(fixture, {
        knowledgeId: "global-hit",
        layer: "global",
        projectId: null,
        action: "read",
        createdAt: at(-3 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.usage[0]).toMatchObject({ knowledgeId: "global-hit", hitCount: 1 });
      expect(report.staleCount).toBe(0);
    });
  });

  test("候選清單受 limit 限制，但計數反映全部", async () => {
    await withKnowledgeFixture(async (fixture) => {
      for (let index = 0; index < 4; index += 1) {
        seedScopedKnowledge(fixture, { knowledgeId: `stale-${index}` });
      }

      const report = healthOf(fixture, {
        now: laterDays(40),
        limit: 2,
      });

      expect(report.staleCount).toBe(4);
      expect(report.staleCandidates).toHaveLength(2);
    });
  });

  test("其他專案的同名知識與命中不列入統計", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "shared-id" });
      seedScopedKnowledge(fixture, { knowledgeId: "shared-global", layer: "global" });
      withHealthDatabase(fixture, (db) => {
        insertTestProject(db, "other-project");
        createKnowledgeEntry(
          db,
          {
            knowledgeId: "shared-id",
            layer: "project",
            projectId: "other-project",
            kind: "memory",
            type: "decision",
            title: "別的專案的決策",
            content: "# 別的專案的決策\n\n內容。\n",
            actor: "build",
          },
          { env: fixture.env },
        );
      });
      insertUsageEvent(fixture, {
        knowledgeId: "shared-id",
        projectId: "other-project",
        action: "brief_hit",
        details: { workId: "work-other", knowledgeType: "decision" },
        createdAt: at(-2 * DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "shared-global",
        layer: "global",
        projectId: "other-project",
        action: "brief_hit",
        details: { workId: "work-other", knowledgeType: "decision" },
        createdAt: at(-2 * DAY_MS),
      });
      insertReviewedEvent(fixture, {
        workId: "work-other",
        verdict: "reject",
        createdAt: at(-1 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.activeCount).toBe(2);
      expect(report.usage).toHaveLength(2);
      expect(report.usage).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ knowledgeId: "shared-global", hitCount: 0 }),
          expect.objectContaining({ knowledgeId: "shared-id", hitCount: 0 }),
        ]),
      );
      expect(report.ineffectiveCount).toBe(0);
    });
  });

  test("scope 選項可限制專案層或全域層", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedScopedKnowledge(fixture, { knowledgeId: "project-scope" });
      seedScopedKnowledge(fixture, { knowledgeId: "global-scope", layer: "global" });

      const projectOnly = healthOf(fixture, {
        scope: "project",
      });
      expect(projectOnly.usage.map((row) => row.knowledgeId)).toEqual(["project-scope"]);

      const globalOnly = healthOf(fixture, {
        scope: "global",
      });
      expect(globalOnly.usage.map((row) => row.knowledgeId)).toEqual(["global-scope"]);
    });
  });
});

describe("低效規則候選", () => {
  test("brief_hit 後工作出現 reject 審查結論算低效", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedDecision(fixture);
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        details: { workId: "work-a", knowledgeType: "decision" },
        createdAt: at(-2 * DAY_MS),
      });
      insertReviewedEvent(fixture, {
        workId: "work-a",
        verdict: "reject",
        createdAt: at(-1 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.ineffectiveCount).toBe(1);
      expect(report.ineffectiveCandidates[0]).toMatchObject({
        knowledgeId: "ineffective-decision",
        triggerCount: 1,
        workIds: ["work-a"],
        reviewRejects: 1,
        reviewConcerns: 0,
        signalNotes: 0,
      });
      expect(report.ineffectiveCandidates[0]?.reason).toContain("reject");
    });
  });

  test("concerns 與命中後新增的 signal_note 一起累計", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedDecision(fixture);
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        details: { workId: "work-a", knowledgeType: "decision" },
        createdAt: at(-2 * DAY_MS),
      });
      insertReviewedEvent(fixture, {
        workId: "work-a",
        verdict: "concerns",
        createdAt: at(-1 * DAY_MS),
      });
      insertSignal(fixture, { workId: "work-a", createdAt: at(-60_000) });
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        details: { workId: "work-b", knowledgeType: "decision" },
        createdAt: at(-30 * DAY_MS),
      });
      insertReviewedEvent(fixture, {
        workId: "work-b",
        verdict: "reject",
        createdAt: at(-20 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.ineffectiveCount).toBe(1);
      expect(report.ineffectiveCandidates[0]).toMatchObject({
        triggerCount: 2,
        reviewRejects: 1,
        reviewConcerns: 1,
        signalNotes: 1,
      });
      expect([...(report.ineffectiveCandidates[0]?.workIds ?? [])].sort()).toEqual([
        "work-a",
        "work-b",
      ]);
    });
  });

  test("approve 與命中前的舊訊號不誤報", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedDecision(fixture);
      insertSignal(fixture, { workId: "work-a", createdAt: at(-10 * DAY_MS) });
      insertReviewedEvent(fixture, {
        workId: "work-a",
        verdict: "reject",
        createdAt: at(-9 * DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        details: { workId: "work-a", knowledgeType: "decision" },
        createdAt: at(-5 * DAY_MS),
      });
      insertReviewedEvent(fixture, {
        workId: "work-a",
        verdict: "approve",
        createdAt: at(-1 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.ineffectiveCount).toBe(0);
      expect(report.ineffectiveCandidates).toEqual([]);
    });
  });

  test("缺少 workId 的 brief_hit 不歸因到任何工作", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedDecision(fixture);
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        createdAt: at(-2 * DAY_MS),
      });
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        details: { knowledgeType: "decision" },
        createdAt: at(-2 * DAY_MS),
      });
      insertReviewedEvent(fixture, {
        workId: "work-a",
        verdict: "reject",
        createdAt: at(-1 * DAY_MS),
      });

      const report = healthOf(fixture);

      expect(report.ineffectiveCount).toBe(0);
    });
  });

  test("損壞的 details 透過 stored-json 嚴格解析回 INTERNAL_ERROR", async () => {
    await withKnowledgeFixture(async (fixture) => {
      seedDecision(fixture);
      insertUsageEvent(fixture, {
        knowledgeId: "ineffective-decision",
        action: "brief_hit",
        rawDetails: "{not-json",
        createdAt: at(-2 * DAY_MS),
      });

      expect(() => healthOf(fixture)).toThrow(
        SmileworkError,
      );
    });
  });
});
