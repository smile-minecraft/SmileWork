import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { expectFail, expectOk, withWorkTools } from "./helpers.ts";

interface LeaseRow {
  owner: string;
  worker_session_id: string | null;
  lease_expires_at: string | null;
  completed_commit: string | null;
  version: number;
}

function readLeaseRow(openDb: () => Database, workId: string): LeaseRow {
  const db = openDb();
  try {
    const row = db
      .query<LeaseRow, [string]>(
        `SELECT owner, worker_session_id, lease_expires_at, completed_commit, version
         FROM work_items WHERE work_id = ?`,
      )
      .get(workId);
    if (!row) throw new Error(`找不到工作：${workId}`);
    return row;
  } finally {
    db.close();
  }
}

function expireLease(openDb: () => Database, workId: string, expiresAt: string): void {
  const db = openDb();
  try {
    db.query("UPDATE work_items SET lease_expires_at = ? WHERE work_id = ?").run(expiresAt, workId);
  } finally {
    db.close();
  }
}

function leaseExpiredEvents(openDb: () => Database, workId: string): Array<{
  actor: string;
  summary: string | null;
  details: string | null;
}> {
  const db = openDb();
  try {
    return db
      .query<{ actor: string; summary: string | null; details: string | null }, [string]>(
        `SELECT actor, summary, details FROM events
         WHERE work_id = ? AND kind = 'lease_expired' ORDER BY sequence`,
      )
      .all(workId);
  } finally {
    db.close();
  }
}

describe("蜂群租約認領與續期", () => {
  test("認領時寫入租約與子會話，WorkView 輸出三個新欄位", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "租約工作" })).data.work;
      expect(work.workerSessionId).toBeNull();
      expect(work.leaseExpiresAt).toBeNull();
      expect(work.completedCommit).toBeNull();

      const before = Date.now();
      const claimed = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          leaseTtlSeconds: 600,
          workerSessionId: "ses-lease-1",
        }),
      ).data.work;

      expect(claimed.owner).toBe("build");
      expect(claimed.workerSessionId).toBe("ses-lease-1");
      const expiresAt = Date.parse(claimed.leaseExpiresAt as string);
      expect(expiresAt).toBeGreaterThanOrEqual(before + 600_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 600_000);
      expect(claimed.completedCommit).toBeNull();

      const row = readLeaseRow(context.openDb, work.id);
      expect(row.worker_session_id).toBe("ses-lease-1");
      expect(row.lease_expires_at).toBe(claimed.leaseExpiresAt);
    });
  });

  test("WorkView 的 completedCommit 直接反映資料庫欄位", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "完成 commit" })).data.work;
      const db = context.openDb();
      try {
        db.query("UPDATE work_items SET completed_commit = ? WHERE work_id = ?").run("deadbeef", work.id);
      } finally {
        db.close();
      }
      const fetched = expectOk(await context.call("work_get", { id: work.id })).data.work;
      expect(fetched.completedCommit).toBe("deadbeef");
    });
  });

  test("owner 帶 leaseTtlSeconds 續期會延長租約", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "續期工作" })).data.work;
      const claimed = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          leaseTtlSeconds: 60,
          workerSessionId: "ses-lease-2",
        }),
      ).data.work;
      expireLease(context.openDb, work.id, "2000-01-01T00:00:00.000Z");

      const renewed = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: claimed.version,
          leaseTtlSeconds: 3600,
        }),
      ).data.work;

      expect(renewed.workerSessionId).toBe("ses-lease-2");
      expect(Date.parse(renewed.leaseExpiresAt as string)).toBeGreaterThan(Date.now() + 3_000_000);
      const row = readLeaseRow(context.openDb, work.id);
      expect(row.lease_expires_at).toBe(renewed.leaseExpiresAt);
    });
  });

  test("租約未過期時既有的認領與 takeover 規則不變，也不寫 lease_expired", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "未過期租約" })).data.work;
      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          leaseTtlSeconds: 600,
        }),
      );

      const blocked = expectFail(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: 2,
        }),
      );
      expect(blocked.code).toBe("WORK_ALREADY_CLAIMED");
      expect(leaseExpiredEvents(context.openDb, work.id)).toHaveLength(0);

      // 既有 takeover 規則仍可接手，但租約未過期不算過期接手。
      const takenOver = expectOk(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: 2,
          takeover: true,
          leaseTtlSeconds: 600,
        }),
      ).data.work;
      expect(takenOver.owner).toBe("other");
      expect(leaseExpiredEvents(context.openDb, work.id)).toHaveLength(0);
    });
  });

  test("租約過期後 takeover 接手成功並留下 lease_expired 事件", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "過期接手" })).data.work;
      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          leaseTtlSeconds: 60,
          workerSessionId: "ses-dead",
        }),
      );
      const expiredAt = "2000-01-01T00:00:00.000Z";
      expireLease(context.openDb, work.id, expiredAt);

      const takenOver = expectOk(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: 2,
          takeover: true,
          leaseTtlSeconds: 900,
          workerSessionId: "ses-new",
        }),
      ).data.work;

      expect(takenOver.owner).toBe("other");
      expect(takenOver.workerSessionId).toBe("ses-new");
      expect(Date.parse(takenOver.leaseExpiresAt as string)).toBeGreaterThan(Date.now());

      const events = leaseExpiredEvents(context.openDb, work.id);
      expect(events).toHaveLength(1);
      expect(events[0]!.actor).toBe("other");
      expect(events[0]!.summary).toContain("build");
      expect(events[0]!.summary).toContain(expiredAt);
      const details = JSON.parse(events[0]!.details ?? "{}") as Record<string, unknown>;
      expect(details.previousOwner).toBe("build");
      expect(details.leaseExpiresAt).toBe(expiredAt);
    });
  });

  test("沒有租約的進行中工作 takeover 不會產生 lease_expired 事件", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "無租約" })).data.work;
      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
        }),
      );

      const takenOver = expectOk(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: 2,
          takeover: true,
        }),
      ).data.work;

      expect(takenOver.owner).toBe("other");
      expect(takenOver.leaseExpiresAt).toBeNull();
      expect(leaseExpiredEvents(context.openDb, work.id)).toHaveLength(0);
    });
  });

  test("過期接手但沒帶新租約時，清掉前任的租約與子會話，不再列為過期", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(
        await context.call("work_create", { title: "接手不續租", scopePaths: ["src/lease"] }),
      ).data.work;
      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          leaseTtlSeconds: 60,
          workerSessionId: "ses-dead",
        }),
      );
      expireLease(context.openDb, work.id, "2000-01-01T00:00:00.000Z");

      const takenOver = expectOk(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: 2,
          takeover: true,
        }),
      ).data.work;

      expect(takenOver.owner).toBe("other");
      expect(takenOver.leaseExpiresAt).toBeNull();
      expect(takenOver.workerSessionId).toBeNull();
      expect(leaseExpiredEvents(context.openDb, work.id)).toHaveLength(1);

      const ready = expectOk(await context.call("work_ready", {})).data;
      expect(ready.expiredLeases).toHaveLength(0);
    });
  });

  test("離開進行中後重新認領，沒帶租約時不沿用上一輪的租約與子會話", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "重新認領" })).data.work;
      const claimed = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          leaseTtlSeconds: 60,
          workerSessionId: "ses-old",
        }),
      ).data.work;
      const blocked = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: claimed.version,
          status: "blocked",
        }),
      ).data.work;
      expireLease(context.openDb, work.id, "2000-01-01T00:00:00.000Z");

      const reclaimed = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: blocked.version,
          status: "in_progress",
        }),
      ).data.work;

      expect(reclaimed.leaseExpiresAt).toBeNull();
      expect(reclaimed.workerSessionId).toBeNull();
      const ready = expectOk(await context.call("work_ready", {})).data;
      expect(ready.expiredLeases).toHaveLength(0);
    });
  });
  test("租約參數在領域層驗證：TTL 須為 1–86400 的整數，session 不可空白", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "租約參數" })).data.work;
      for (const leaseTtlSeconds of [0, 1.5, 86401]) {
        const failed = expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: 1,
            status: "in_progress",
            leaseTtlSeconds,
          }),
        );
        expect(failed.code).toBe("VALIDATION_ERROR");
      }
      const blank = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          workerSessionId: "   ",
        }),
      );
      expect(blank.code).toBe("VALIDATION_ERROR");
      expect(readLeaseRow(context.openDb, work.id).version).toBe(1);
    });
  });
});
