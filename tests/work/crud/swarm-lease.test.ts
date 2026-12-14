import { describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../../src/db/index.ts";
import { toolByName } from "../../../src/mcp/registry.ts";
import { runTool } from "../../../src/mcp/result.ts";
import type { ToolResult } from "../../../src/shared/result.ts";
import { readGitHead } from "../../../src/verify/git-state.ts";
import { createGitWorktree } from "../../helpers/git.ts";
import { withTempDir, withTempHome } from "../../helpers/temp.ts";
import { expectFail, expectOk, withWorkTools, type WorkTestContext } from "./helpers.ts";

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

function git(cwd: string, args: readonly string[]): void {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "SmileWork Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "SmileWork Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} 失敗：${result.stderr.toString("utf8")}`);
  }
}

/** 在專案 repo 上建立 linked worktree，當作工作綁定的 worktree。 */
async function createBoundRepo(context: WorkTestContext, name: string): Promise<string> {
  return createGitWorktree(
    context.projectPath,
    join(context.home, "..", "worktrees", name),
    `feat/${name}`,
  );
}

/** 建立工作並在認領時綁定 worktree。 */
async function startBoundWork(
  context: WorkTestContext,
  worktreePath: string,
  input: Record<string, unknown> = {},
): Promise<{ id: string; version: number }> {
  const work = expectOk(
    await context.call("work_create", { title: "worktree 閘門", ...input }),
  ).data.work;
  const started = expectOk(
    await context.call("work_update", {
      id: work.id,
      expectedVersion: 1,
      status: "in_progress",
      worktreePath,
      branchName: "feat/bound",
    }),
  ).data.work;
  return { id: started.id, version: started.version };
}

function writeVerifyScript(worktreePath: string, exitCode: number): void {
  mkdirSync(join(worktreePath, "scripts"), { recursive: true });
  const script = join(worktreePath, "scripts", "verify.sh");
  writeFileSync(script, `#!/bin/sh\necho "worktree verify"\nexit ${exitCode}\n`, "utf8");
  chmodSync(script, 0o755);
}

function commitAll(worktreePath: string, message: string): void {
  git(worktreePath, ["add", "-A"]);
  git(worktreePath, ["commit", "-m", message]);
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

describe("worktree 綁定時的送審與結案閘門", () => {
  test("送審以綁定 worktree 的指紋為準，主 repo 的改動不影響", async () => {
    await withWorkTools(async (context) => {
      const worktree = await createBoundRepo(context, "review-worktree");
      const work = await startBoundWork(context, worktree, { risk: "medium" });
      writeVerifyScript(worktree, 0);
      commitAll(worktree, "add verify script");

      const verified = expectOk(await context.call("verify_run", { workId: work.id, runner: "script", script: "verify" })).data;
      expect(verified).toMatchObject({ passed: true, workingTreeClean: true });

      // 主 repo 有未提交改動；若閘門錯看主 repo 就會因指紋不同而擋下。
      writeFileSync(join(context.projectPath, "main-only.txt"), "dirty\n", "utf8");

      const submitted = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "review",
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review", worktreePath: worktree });
    });
  });

  test("綁定的 worktree 不存在時送審 fail closed，不退回主 repo", async () => {
    await withWorkTools(async (context) => {
      const missing = join(context.home, "unmounted-worktree");
      const work = await startBoundWork(context, missing, { risk: "low" });

      const submitted = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: work.version,
          status: "review",
        }),
      );
      expect(submitted.code).toBe("INVALID_CWD");
      expect(String(submitted.message)).toContain("worktree 不存在或磁碟未掛載");
      expect(String(submitted.message)).toContain(missing);

      const row = readLeaseRow(context.openDb, work.id);
      expect(row.version).toBe(work.version);
    });
  });

  test("結案對準 worktree 的 scopePaths，成功時把 worktree HEAD 寫進 completed_commit", async () => {
    await withWorkTools(async (context) => {
      const worktree = await createBoundRepo(context, "complete-worktree");
      const work = await startBoundWork(context, worktree, {
        risk: "medium",
        scopePaths: ["scripts", "src"],
        acceptance: ["可以結案"],
      });
      writeVerifyScript(worktree, 0);
      commitAll(worktree, "add verify script");

      // 範圍外檔案先就位再驗證，讓證據指紋與結案當下一致。
      writeFileSync(join(worktree, "src-note.txt"), "outside scope\n", "utf8");
      const verified = expectOk(
        await context.call("verify_run", { workId: work.id, runner: "script", script: "verify" }),
      ).data;
      expect(verified.passed).toBe(true);
      const evidenceId = (verified.evidence as { evidenceId: string }).evidenceId;

      const blocked = expectFail(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: work.version,
          acceptance: [{ criterion: "可以結案", met: true, evidenceIds: [evidenceId] }],
        }),
      );
      expect(blocked.code).toBe("SCOPE_VIOLATION");
      expect(blocked.data).toMatchObject({ scopeViolations: ["src-note.txt"] });

      // 移除範圍外檔案後重新驗證再結案，並記錄綁定 worktree 的 HEAD。
      rmSync(join(worktree, "src-note.txt"));
      const reverified = expectOk(
        await context.call("verify_run", { workId: work.id, runner: "script", script: "verify" }),
      ).data;
      const reverifiedId = (reverified.evidence as { evidenceId: string }).evidenceId;
      const completed = expectOk(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: work.version,
          acceptance: [{ criterion: "可以結案", met: true, evidenceIds: [reverifiedId] }],
        }),
      ).data;
      const head = readGitHead(worktree);
      expect(completed).toMatchObject({ status: "done", completedCommit: head });
      expect(readLeaseRow(context.openDb, work.id).completed_commit).toBe(head);
      expect(readGitHead(context.projectPath)).not.toBe(head);

      const fetched = expectOk(await context.call("work_get", { id: work.id })).data.work;
      expect(fetched.completedCommit).toBe(head);
    });
  });

  test("非 git 專案結案時 completed_commit 維持 NULL", async () => {
    await withTempHome("work-plain", async (home) => {
      await withTempDir("work-plain-root", async (plain) => {
        writeVerifyScript(plain, 0);
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          SMILEWORK_HOME: home,
          SMILEWORK_PROJECT: plain,
          SMILEWORK_ACTOR: "build",
          SMILEWORK_MODEL: "test-model",
        };
        const call = async (name: string, input: Record<string, unknown>) => {
          const tool = toolByName(name);
          if (!tool) throw new Error(`registry 找不到工具：${name}`);
          const result = await runTool(tool, input, { env });
          const block = result.content[0];
          if (block?.type !== "text") throw new Error(`工具 ${name} 沒有回傳文字內容。`);
          return JSON.parse(block.text) as ToolResult;
        };

        const work = expectOk(await call("work_create", { title: "純目錄", risk: "low", acceptance: ["純目錄"] }))
          .data.work;
        const started = expectOk(
          await call("work_update", {
            id: work.id,
            expectedVersion: 1,
            status: "in_progress",
            worktreePath: plain,
          }),
        ).data.work;
        const verified = expectOk(await call("verify_run", { workId: work.id, runner: "script", script: "verify" }))
          .data;
        expect(verified.gitHead).toBeNull();

        const completed = expectOk(
          await call("work_complete", {
            id: work.id,
            expectedVersion: started.version,
            acceptance: [
              {
                criterion: "純目錄",
                met: true,
                evidenceIds: [(verified.evidence as { evidenceId: string }).evidenceId],
              },
            ],
          }),
        ).data;
        expect(completed).toMatchObject({ status: "done", completedCommit: null });

        const db = openDatabase({ home });
        try {
          const row = db
            .query<{ completed_commit: string | null }, [string]>(
              "SELECT completed_commit FROM work_items WHERE work_id = ?",
            )
            .get(work.id);
          expect(row?.completed_commit).toBeNull();
        } finally {
          db.close();
        }
      });
    });
  });

  test("綁定的 worktree 不存在時結案 fail closed", async () => {
    await withWorkTools(async (context) => {
      const missing = join(context.home, "..", "gone-worktree");
      const work = await startBoundWork(context, missing, { risk: "low", acceptance: ["不存在"] });

      const completed = expectFail(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: work.version,
          acceptance: [{ criterion: "不存在", met: true, evidenceIds: [] }],
        }),
      );
      expect(completed.code).toBe("INVALID_CWD");
      expect(String(completed.message)).toContain("worktree 不存在或磁碟未掛載");
      expect(readLeaseRow(context.openDb, work.id).version).toBe(work.version);
    });
  });
});
