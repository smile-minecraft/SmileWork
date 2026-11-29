import { describe, expect, test } from "bun:test";
import { expectOk, markWorkDone, withWorkTools } from "./helpers.ts";

describe("work_ready", () => {
  test("只列依賴都 done 的項目，依賴完成後立刻出現", async () => {
    await withWorkTools(async (context) => {
      const first = expectOk(await context.call("work_create", { title: "第一關" })).data.work;
      const second = expectOk(
        await context.call("work_create", { title: "第二關", dependsOn: [first.id] }),
      ).data.work;
      const third = expectOk(
        await context.call("work_create", { title: "第三關", dependsOn: [second.id] }),
      ).data.work;
      const independent = expectOk(
        await context.call("work_create", { title: "獨立工作" }),
      ).data.work;

      const before = expectOk(await context.call("work_ready", {}));
      expect(before.data.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [first.id, independent.id].sort(),
      );

      markWorkDone(context.home, first.id);

      const afterFirst = expectOk(await context.call("work_ready", {}));
      expect(afterFirst.data.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [independent.id, second.id].sort(),
      );

      markWorkDone(context.home, second.id);

      const afterSecond = expectOk(await context.call("work_ready", {}));
      expect(afterSecond.data.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [independent.id, third.id].sort(),
      );

      for (const item of afterSecond.data.items) {
        expect(item.status).toBe("open");
        expect(Array.isArray(item.dependsOn)).toBe(true);
      }
    });
  });

  test("依賴被取消時仍然阻擋，不會出現在 ready", async () => {
    await withWorkTools(async (context) => {
      const dependency = expectOk(await context.call("work_create", { title: "會取消的依賴" })).data.work;
      const waiting = expectOk(
        await context.call("work_create", { title: "等待取消的依賴", dependsOn: [dependency.id] }),
      ).data.work;

      expectOk(
        await context.call("work_update", {
          id: dependency.id,
          expectedVersion: 1,
          status: "cancelled",
        }),
      );

      const ready = expectOk(await context.call("work_ready", {}));
      expect(ready.data.items.map((item: { id: string }) => item.id)).not.toContain(waiting.id);
      expect(ready.data.items.map((item: { id: string }) => item.id)).not.toContain(dependency.id);
    });
  });

  test("進行中或阻塞的工作不算可開始", async () => {
    await withWorkTools(async (context) => {
      const inProgress = expectOk(
        await context.call("work_create", { title: "進行中" }),
      ).data.work;
      expectOk(
        await context.call("work_update", {
          id: inProgress.id,
          expectedVersion: 1,
          status: "in_progress",
        }),
      );

      const blocked = expectOk(await context.call("work_create", { title: "阻塞" })).data.work;
      expectOk(
        await context.call("work_update", {
          id: blocked.id,
          expectedVersion: 1,
          status: "blocked",
        }),
      );

      const ready = expectOk(await context.call("work_ready", {}));
      expect(ready.data.items).toEqual([]);
    });
  });

  test("標記與進行中工作 scopePaths 的交集：目錄前綴、檔案與 glob", async () => {
    await withWorkTools(async (context) => {
      const running = expectOk(
        await context.call("work_create", { title: "進行中：改目錄", scopePaths: ["src/work/"] }),
      ).data.work;
      expectOk(
        await context.call("work_update", {
          id: running.id,
          expectedVersion: 1,
          status: "in_progress",
        }),
      );

      const fileCandidate = expectOk(
        await context.call("work_create", { title: "候選：改檔案", scopePaths: ["src/work/crud.ts"] }),
      ).data.work;
      const globCandidate = expectOk(
        await context.call("work_create", { title: "候選：glob", scopePaths: ["src/work/*.ts"] }),
      ).data.work;
      const freeCandidate = expectOk(
        await context.call("work_create", { title: "候選：其他", scopePaths: ["src/tools/work/"] }),
      ).data.work;
      const unscopedCandidate = expectOk(
        await context.call("work_create", { title: "候選：未填範圍" }),
      ).data.work;

      const ready = expectOk(await context.call("work_ready", {}));
      const byId = new Map<string, any>(
        (ready.data.items as Array<{ id: string }>).map((item) => [item.id, item]),
      );

      const expectedConflict = (overlappingPaths: string[]) => [
        {
          workId: running.id,
          title: "進行中：改目錄",
          owner: "build",
          overlappingPaths,
        },
      ];
      expect(byId.get(fileCandidate.id)?.scopeConflicts).toEqual(
        expectedConflict(["src/work/crud.ts"]),
      );
      expect(byId.get(globCandidate.id)?.scopeConflicts).toEqual(
        expectedConflict(["src/work/*.ts"]),
      );
      expect(byId.get(freeCandidate.id)?.scopeConflicts).toEqual([]);
      expect(byId.get(unscopedCandidate.id)?.scopeConflicts).toEqual([]);
    });
  });

  test("忽略 scopePaths 為空的進行中工作，並可列出多筆衝突", async () => {
    await withWorkTools(async (context) => {
      const unscopedRunning = expectOk(
        await context.call("work_create", { title: "進行中：未填範圍" }),
      ).data.work;
      const scopedRunning = expectOk(
        await context.call("work_create", { title: "進行中：工具", scopePaths: ["src/tools/"] }),
      ).data.work;
      for (const running of [unscopedRunning, scopedRunning]) {
        expectOk(
          await context.call("work_update", {
            id: running.id,
            expectedVersion: 1,
            status: "in_progress",
          }),
        );
      }

      const candidate = expectOk(
        await context.call("work_create", {
          title: "候選：跨目錄",
          scopePaths: ["src/tools/work/ready.ts", "src/domain/work.ts"],
        }),
      ).data.work;

      const ready = expectOk(await context.call("work_ready", {}));
      const item = ready.data.items.find(
        (entry: { id: string }) => entry.id === candidate.id,
      );
      expect(item.scopeConflicts).toEqual([
        {
          workId: scopedRunning.id,
          title: "進行中：工具",
          owner: "build",
          overlappingPaths: ["src/tools/work/ready.ts"],
        },
      ]);
    });
  });

  test("excludeConflicting 過濾衝突項目並在 summary 說明", async () => {
    await withWorkTools(async (context) => {
      const running = expectOk(
        await context.call("work_create", { title: "進行中", scopePaths: ["src/work/"] }),
      ).data.work;
      expectOk(
        await context.call("work_update", {
          id: running.id,
          expectedVersion: 1,
          status: "in_progress",
        }),
      );
      const conflicting = expectOk(
        await context.call("work_create", { title: "衝突候選", scopePaths: ["src/work/crud.ts"] }),
      ).data.work;
      const free = expectOk(
        await context.call("work_create", { title: "無衝突候選", scopePaths: ["tests/work/"] }),
      ).data.work;

      const all = expectOk(await context.call("work_ready", {}));
      expect(all.data.items.map((item: { id: string }) => item.id).sort()).toEqual(
        [conflicting.id, free.id].sort(),
      );
      expect(all.summary).toContain("衝突");

      const filtered = expectOk(
        await context.call("work_ready", { excludeConflicting: true }),
      );
      expect(filtered.data.items.map((item: { id: string }) => item.id)).toEqual([free.id]);
      expect(filtered.summary).toContain("排除 1 筆");
    });
  });
});
