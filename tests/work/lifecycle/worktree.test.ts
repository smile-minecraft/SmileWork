import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { failureFromError, type ToolResult } from "../../../src/shared/result.ts";
import { readGitHead } from "../../../src/verify/git-state.ts";
import type { ToolContext } from "../../../src/mcp/types.ts";
import { createGitRepo } from "../../helpers/git.ts";
import { withTempDir } from "../../helpers/temp.ts";
import {
  callComplete,
  callReview,
  insertEvidence,
  insertWork,
  readWork,
  withLifecycle,
} from "./helpers.ts";

/** 直接呼叫 handler 時把例外轉成 MCP 外框，處理方式和 runTool 相同。 */
async function completeEnvelope(
  context: ToolContext,
  input: Record<string, unknown>,
): Promise<ToolResult> {
  try {
    return await callComplete(context, input);
  } catch (error) {
    return failureFromError(error);
  }
}

/** 在暫存目錄建立一個獨立 repo，當作工作綁定的 worktree。 */
async function withBoundRepo(run: (repo: string) => Promise<void>): Promise<void> {
  await withTempDir("lifecycle-worktree", async (root) => {
    await run(await createGitRepo(join(root, "worktree")));
  });
}

describe("work_complete 與綁定的 worktree", () => {
  test("結案時寫入綁定 worktree 的 HEAD，回應與 WorkView 都看得到", async () => {
    await withBoundRepo(async (repo) => {
      await withLifecycle(
        async ({ db, projectId, context }) => {
          const workId = insertWork(db, projectId, {
            acceptance: ["完成"],
            worktreePath: repo,
          });
          const evidenceId = insertEvidence(db, projectId, workId);

          const result = await callComplete(context, {
            id: workId,
            expectedVersion: 1,
            acceptance: [{ criterion: "完成", met: true, evidenceIds: [evidenceId] }],
          });

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          const head = readGitHead(repo);
          expect(head).toMatch(/^[0-9a-f]{40}$/);
          expect(result.data).toMatchObject({ completedCommit: head });
          expect(readWork(db, workId)?.completed_commit).toBe(head);
        },
        { projectRoot: repo },
      );
    });
  });

  test("非 git 目錄維持 NULL，結案不因此失敗", async () => {
    await withTempDir("lifecycle-plain", async (root) => {
      const plain = join(root, "plain");
      mkdirSync(plain, { recursive: true });
      await withLifecycle(
        async ({ db, projectId, context }) => {
          const workId = insertWork(db, projectId, {
            acceptance: ["完成"],
            worktreePath: plain,
          });
          const evidenceId = insertEvidence(db, projectId, workId);

          const result = await callComplete(context, {
            id: workId,
            expectedVersion: 1,
            acceptance: [{ criterion: "完成", met: true, evidenceIds: [evidenceId] }],
          });

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.data).toMatchObject({ completedCommit: null });
          expect(readWork(db, workId)?.completed_commit).toBeNull();
        },
        { projectRoot: plain },
      );
    });
  });

  test("綁定的 worktree 不存在時 fail closed，工作維持原狀態", async () => {
    await withLifecycle(
      async ({ db, projectId, context }) => {
        const missing = "/nonexistent/smilework-worktree";
        rmSync(missing, { recursive: true, force: true });
        const workId = insertWork(db, projectId, {
          acceptance: ["完成"],
          status: "in_progress",
          worktreePath: missing,
        });
        const evidenceId = insertEvidence(db, projectId, workId);

        const result = await completeEnvelope(context, {
          id: workId,
          expectedVersion: 1,
          acceptance: [{ criterion: "完成", met: true, evidenceIds: [evidenceId] }],
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.code).toBe("INVALID_CWD");
        expect(result.message).toContain("worktree 不存在或磁碟未掛載");
        expect(result.message).toContain(missing);
        expect(readWork(db, workId)).toMatchObject({ status: "in_progress", version: 1 });
      },
      { projectRoot: "/nonexistent/smilework-project" },
    );
  });

  test("未綁定 worktree 的工作維持用專案根目錄取 HEAD", async () => {
    await withBoundRepo(async (repo) => {
      await withLifecycle(
        async ({ db, projectId, context }) => {
          const workId = insertWork(db, projectId, { acceptance: ["完成"] });
          const evidenceId = insertEvidence(db, projectId, workId);

          const result = await callComplete(context, {
            id: workId,
            expectedVersion: 1,
            acceptance: [{ criterion: "完成", met: true, evidenceIds: [evidenceId] }],
          });

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.data).toMatchObject({ completedCommit: readGitHead(repo) });
        },
        { projectRoot: repo },
      );
    });
  });
});

describe("work_review 與綁定的 worktree", () => {
  test("審查不因 worktree 綁定而改變行為", async () => {
    await withBoundRepo(async (repo) => {
      await withLifecycle(
        async ({ db, projectId, context }) => {
          const workId = insertWork(db, projectId, {
            status: "in_progress",
            worktreePath: repo,
          });
          writeFileSync(join(repo, "README.md"), "# changed\n", "utf8");

          const result = await callReview(context, {
            id: workId,
            expectedVersion: 1,
            verdict: "concerns",
            reviewer: "momus",
          });

          expect(result.ok).toBe(true);
          if (!result.ok) return;
          expect(result.data).toMatchObject({ status: "review", verdict: "concerns" });
        },
        { projectRoot: repo },
      );
    });
  });
});
