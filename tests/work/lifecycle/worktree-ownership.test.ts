import { describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ToolContext } from "../../../src/mcp/types.ts";
import { SmileworkError } from "../../../src/shared/errors.ts";
import { failureFromError, type ToolResult } from "../../../src/shared/result.ts";
import { resolveWorkRoot } from "../../../src/work/lifecycle.ts";
import { createGitRepo, createGitWorktree } from "../../helpers/git.ts";
import { withTempDir } from "../../helpers/temp.ts";
import {
  callComplete,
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

/** resolveWorkRoot 應該丟出的錯誤；沒丟或丟錯型別都算測試失敗。 */
function rootError(run: () => string): SmileworkError {
  try {
    const root = run();
    throw new Error(`預期 resolveWorkRoot 失敗，實際回傳：${root}`);
  } catch (error) {
    if (error instanceof SmileworkError) return error;
    throw error;
  }
}

describe("resolveWorkRoot 的 worktree 歸屬檢查", () => {
  test("同一個 repo 的 linked worktree 可以當作工作根目錄", async () => {
    await withTempDir("worktree-owner", async (root) => {
      const repo = await createGitRepo(join(root, "repo"));
      const worktree = await createGitWorktree(repo, join(root, "wt"), "feat/wt");

      expect(resolveWorkRoot({ projectRoot: repo, worktreePath: worktree })).toBe(
        realpathSync(worktree),
      );
    });
  });

  test("外部 repo 不能當作工作根目錄", async () => {
    await withTempDir("worktree-owner", async (root) => {
      const repo = await createGitRepo(join(root, "repo"));
      const foreign = await createGitRepo(join(root, "foreign"));

      const error = rootError(() => resolveWorkRoot({ projectRoot: repo, worktreePath: foreign }));
      expect(error.code).toBe("INVALID_CWD");
      expect(error.message).toContain("不屬於本專案");
      expect(String(error.data.resolvedWorktree)).toBeTruthy();
    });
  });

  test("專案外的普通目錄不能當作工作根目錄", async () => {
    await withTempDir("worktree-owner", async (root) => {
      const repo = await createGitRepo(join(root, "repo"));
      const plain = join(root, "plain");
      mkdirSync(plain);

      const error = rootError(() => resolveWorkRoot({ projectRoot: repo, worktreePath: plain }));
      expect(error.code).toBe("INVALID_CWD");
      expect(error.message).toContain("不屬於本專案");
    });
  });

  test("相對路徑以專案根目錄為基準，不是行程的工作目錄", async () => {
    await withTempDir("worktree-owner", async (root) => {
      const repo = await createGitRepo(join(root, "repo"));
      const worktree = await createGitWorktree(repo, join(root, "wt"), "feat/relative");

      expect(resolveWorkRoot({ projectRoot: repo, worktreePath: "../wt" })).toBe(
        realpathSync(worktree),
      );
    });
  });

  test("~/ 展開成使用者家目錄，不當成相對路徑", async () => {
    await withTempDir("worktree-owner", async (root) => {
      const repo = await createGitRepo(join(root, "repo"));

      // 家目錄不會是本專案的 git worktree：展開後才會走到歸屬檢查，而不是找不到路徑。
      const error = rootError(() => resolveWorkRoot({ projectRoot: repo, worktreePath: "~" }));
      expect(error.code).toBe("INVALID_CWD");
      expect(error.message).toContain("不屬於本專案");
      expect(String(error.data.resolvedWorktree)).toBe(realpathSync(homedir()));

      const missing = rootError(() =>
        resolveWorkRoot({ projectRoot: repo, worktreePath: "~/smilework-missing-worktree" }),
      );
      expect(missing.message).toContain("worktree 不存在或磁碟未掛載");
    });
  });
});

describe("work_complete 對綁定 worktree 的歸屬檢查", () => {
  test("綁定外部 repo 時結案 fail closed 且不改動工作", async () => {
    await withTempDir("complete-owner", async (root) => {
      const repo = await createGitRepo(join(root, "worktree"));
      const foreign = await createGitRepo(join(root, "foreign"));
      writeFileSync(join(foreign, "note.txt"), "foreign\n", "utf8");

      await withLifecycle(
        async ({ db, projectId, context }) => {
          const workId = insertWork(db, projectId, { acceptance: ["完成"], worktreePath: foreign });
          const evidenceId = insertEvidence(db, projectId, workId);

          const result = await completeEnvelope(context, {
            id: workId,
            expectedVersion: 1,
            acceptance: [{ criterion: "完成", met: true, evidenceIds: [evidenceId] }],
          });

          expect(result.ok).toBe(false);
          if (result.ok) return;
          expect(result.code).toBe("INVALID_CWD");
          expect(readWork(db, workId)?.status).not.toBe("done");
        },
        { projectRoot: repo },
      );
    });
  });
});
