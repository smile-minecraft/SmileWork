import { describe, expect, test } from "bun:test";
import { expectOk, withWorkTools } from "./helpers.ts";

const WORKTREE_PATH = "/tmp/worktrees/smilework/feat-scope-conflict";
const BRANCH_NAME = "feat/scope-conflict";

describe("worktree 綁定", () => {
  test("認領時記下 worktreePath 與 branchName，work_get、work_list、work_ready 都回傳", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "worktree 綁定" })).data.work;
      expect(work.worktreePath).toBeNull();
      expect(work.branchName).toBeNull();

      const claimed = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          status: "in_progress",
          worktreePath: WORKTREE_PATH,
          branchName: BRANCH_NAME,
        }),
      ).data.work;
      expect(claimed).toMatchObject({
        status: "in_progress",
        worktreePath: WORKTREE_PATH,
        branchName: BRANCH_NAME,
        version: 2,
      });

      const fetched = expectOk(await context.call("work_get", { id: work.id })).data.work;
      expect(fetched).toMatchObject({ worktreePath: WORKTREE_PATH, branchName: BRANCH_NAME });

      const brief = expectOk(await context.call("work_get", { id: work.id, format: "brief" }))
        .data.brief as string;
      expect(brief).toContain(WORKTREE_PATH);
      expect(brief).toContain(BRANCH_NAME);

      const listed = expectOk(await context.call("work_list", {})).data.items.find(
        (item: { id: string }) => item.id === work.id,
      );
      expect(listed).toMatchObject({ worktreePath: WORKTREE_PATH, branchName: BRANCH_NAME });
    });
  });

  test("open 工作也能先記下 worktree 欄位，work_ready 會回傳", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "待派工" })).data.work;

      const updated = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          worktreePath: WORKTREE_PATH,
          branchName: BRANCH_NAME,
        }),
      ).data.work;
      expect(updated).toMatchObject({
        status: "open",
        worktreePath: WORKTREE_PATH,
        branchName: BRANCH_NAME,
        version: 2,
      });

      const ready = expectOk(await context.call("work_ready", {}));
      expect(
        ready.data.items.find((item: { id: string }) => item.id === work.id),
      ).toMatchObject({ worktreePath: WORKTREE_PATH, branchName: BRANCH_NAME });
    });
  });

  test("傳 null 清除綁定，空白字串視為清除", async () => {
    await withWorkTools(async (context) => {
      const work = expectOk(await context.call("work_create", { title: "可清除" })).data.work;
      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 1,
          worktreePath: WORKTREE_PATH,
          branchName: BRANCH_NAME,
        }),
      );

      const cleared = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 2,
          worktreePath: null,
          branchName: null,
        }),
      ).data.work;
      expect(cleared.worktreePath).toBeNull();
      expect(cleared.branchName).toBeNull();

      const reset = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: 3,
          worktreePath: `  ${WORKTREE_PATH}  `,
          branchName: "   ",
        }),
      ).data.work;
      expect(reset.worktreePath).toBe(WORKTREE_PATH);
      expect(reset.branchName).toBeNull();
    });
  });
});
