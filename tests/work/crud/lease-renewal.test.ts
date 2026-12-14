import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { expectOk, withWorkTools } from "./helpers.ts";

interface LeaseRow {
  owner: string;
  worker_session_id: string | null;
  lease_expires_at: string | null;
  version: number;
}

function readLeaseRow(openDb: () => Database, workId: string): LeaseRow {
  const db = openDb();
  try {
    const row = db
      .query<LeaseRow, [string]>(
        `SELECT owner, worker_session_id, lease_expires_at, version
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

const EXPIRED_AT = "2020-01-01T00:00:00.000Z";

/** workbee 認領工作並帶上租約，回傳目前版本。 */
async function claimWithLease(
  context: Parameters<Parameters<typeof withWorkTools>[0]>[0],
  input: Record<string, unknown> = {},
): Promise<{ id: string; version: number; leaseExpiresAt: string }> {
  const work = expectOk(await context.callAs("workbee", "work_create", { title: "租約" })).data.work;
  const claimed = expectOk(
    await context.callAs("workbee", "work_update", {
      id: work.id,
      expectedVersion: 1,
      status: "in_progress",
      leaseTtlSeconds: 600,
      workerSessionId: "sess-1",
      ...input,
    }),
  ).data.work;
  const row = readLeaseRow(context.openDb, work.id);
  expect(row.lease_expires_at).not.toBeNull();
  return { id: work.id, version: claimed.version, leaseExpiresAt: row.lease_expires_at as string };
}

describe("租約續期與接手", () => {
  test("主代理代續期時 leaseTtlSeconds 會刷新到期時間", async () => {
    await withWorkTools(async (context) => {
      const work = await claimWithLease(context);

      const renewed = expectOk(
        await context.callAs("main", "work_update", {
          id: work.id,
          expectedVersion: work.version,
          owner: "workbee",
          takeover: true,
          leaseTtlSeconds: 1800,
        }),
      ).data.work;
      expect(renewed.owner).toBe("workbee");

      const row = readLeaseRow(context.openDb, work.id);
      expect(row.owner).toBe("workbee");
      expect(row.worker_session_id).toBe("sess-1");
      expect(row.lease_expires_at).not.toBeNull();
      expect(Date.parse(row.lease_expires_at as string)).toBeGreaterThan(
        Date.parse(work.leaseExpiresAt) + 60_000,
      );
    });
  });

  test("同 owner 換新 workerSessionId 接手過期租約時重新計算到期時間", async () => {
    await withWorkTools(async (context) => {
      const work = await claimWithLease(context);
      expireLease(context.openDb, work.id, EXPIRED_AT);

      expectOk(
        await context.callAs("workbee", "work_update", {
          id: work.id,
          expectedVersion: work.version,
          workerSessionId: "sess-2",
          leaseTtlSeconds: 900,
        }),
      );

      const row = readLeaseRow(context.openDb, work.id);
      expect(row.worker_session_id).toBe("sess-2");
      expect(row.lease_expires_at).not.toBeNull();
      expect(Date.parse(row.lease_expires_at as string)).toBeGreaterThan(Date.now());
    });
  });

  test("同 owner 換新 workerSessionId 接手過期租約但不帶 TTL 時不保留舊過期時間", async () => {
    await withWorkTools(async (context) => {
      const work = await claimWithLease(context);
      expireLease(context.openDb, work.id, EXPIRED_AT);

      expectOk(
        await context.callAs("workbee", "work_update", {
          id: work.id,
          expectedVersion: work.version,
          workerSessionId: "sess-2",
        }),
      );

      const row = readLeaseRow(context.openDb, work.id);
      expect(row.worker_session_id).toBe("sess-2");
      expect(row.lease_expires_at).toBeNull();
    });
  });

  test("非原 owner 從 blocked 恢復 in_progress 時接手 owner", async () => {
    await withWorkTools(async (context) => {
      const work = await claimWithLease(context);
      const blocked = expectOk(
        await context.callAs("workbee", "work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "blocked",
        }),
      ).data.work;

      const resumed = expectOk(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: blocked.version,
          status: "in_progress",
          leaseTtlSeconds: 300,
        }),
      ).data.work;

      expect(resumed.owner).toBe("other");
      expect(resumed.status).toBe("in_progress");
      const row = readLeaseRow(context.openDb, work.id);
      expect(row.owner).toBe("other");
      expect(row.lease_expires_at).not.toBeNull();
    });
  });

  test("非原 owner 從 review 恢復 in_progress 時接手 owner", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(
        await context.callAs("workbee", "work_create", { title: "送審後恢復" }),
      ).data.work;
      const claimed = expectOk(
        await context.callAs("workbee", "work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          risk: "low",
        }),
      ).data.work;
      const reviewing = expectOk(
        await context.callAs("workbee", "work_update", {
          id: work.id,
          expectedVersion: claimed.version,
          status: "review",
        }),
      ).data.work;

      const resumed = expectOk(
        await context.callAs("other", "work_update", {
          id: work.id,
          expectedVersion: reviewing.version,
          status: "in_progress",
          leaseTtlSeconds: 300,
        }),
      ).data.work;

      expect(resumed.owner).toBe("other");
      expect(resumed.status).toBe("in_progress");
      expect(readLeaseRow(context.openDb, work.id).owner).toBe("other");
    });
  });
});
