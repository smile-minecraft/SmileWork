import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expectFail, expectOk, withWorkTools, type WorkTestContext } from "./helpers.ts";

function git(cwd: string, args: string[]): void {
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
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} 失敗：${result.stderr}`);
}

function writeScript(context: WorkTestContext, name: string, body: string): void {
  mkdirSync(join(context.projectPath, "scripts"), { recursive: true });
  const path = join(context.projectPath, "scripts", `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
}

function writeProjectFile(context: WorkTestContext, path: string, content: string): void {
  const absolute = join(context.projectPath, path);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function commitAll(context: WorkTestContext, message: string): void {
  git(context.projectPath, ["add", "-A"]);
  git(context.projectPath, ["commit", "-m", message]);
}

interface WorkSummary {
  id: string;
  version: number;
  workType: string | null;
  requireRepro: boolean;
  maxVerifyAttempts: number | null;
}

async function createWork(
  context: WorkTestContext,
  input: Record<string, unknown> = {},
): Promise<WorkSummary> {
  const work = expectOk(
    await context.call("work_create", { title: "重現驗證鏈", risk: "low", ...input }),
  ).data.work;
  return work as WorkSummary;
}

async function claim(context: WorkTestContext, work: WorkSummary): Promise<WorkSummary> {
  const started = expectOk(
    await context.call("work_update", {
      id: work.id,
      expectedVersion: work.version,
      status: "in_progress",
    }),
  ).data.work;
  return started as WorkSummary;
}

interface VerifyData {
  passed: boolean;
  errorSignature?: string | null;
  evidence: { evidenceId: string; treeFingerprint: string | null; exitCode: number | null };
}

async function verify(
  context: WorkTestContext,
  workId: string,
  options: { script?: string; timeoutMs?: number } = {},
): Promise<VerifyData> {
  return expectOk(
    await context.call("verify_run", {
      workId,
      runner: "script",
      script: options.script ?? "verify",
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    }),
  ).data as VerifyData;
}

function requireReproFailure(result: ReturnType<typeof expectFail>): void {
  expect(result.code).toBe("REPRO_EVIDENCE_REQUIRED");
  expect(result.nextAction).toContain("repro-override");
  expect(result.data).toMatchObject({ requireRepro: true, workId: expect.any(String) });
}

describe("Red-Green 驗證鏈", () => {
  test("bugfix 預設要求重現：先失敗、改過程式碼後以同一指令通過才能送審", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 1");
      const work = await createWork(context, { workType: "bugfix" });
      expect(work).toMatchObject({
        workType: "bugfix",
        requireRepro: true,
        maxVerifyAttempts: null,
      });
      const started = await claim(context, work);

      const failed = await verify(context, work.id);
      expect(failed.passed).toBe(false);

      requireReproFailure(
        expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: started.version,
            status: "review",
          }),
        ),
      );

      writeScript(context, "verify", "exit 0");
      const passed = await verify(context, work.id);
      expect(passed.passed).toBe(true);
      expect(passed.evidence.treeFingerprint).not.toBe(failed.evidence.treeFingerprint);

      const submitted = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review" });
    });
  });

  test("未改動程式碼就跑出通過證據時不算重現", async () => {
    await withWorkTools(async (context) => {
      const marker = join(context.home, "switch");
      // 腳本固定在 repo 內，行為由 repo 外的檔案控制，讓兩次驗證的 treeFingerprint 相同。
      writeScript(context, "verify", `if [ -f "${marker}" ]; then exit 0; fi\nexit 1`);
      commitAll(context, "add verify script");

      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);

      const failed = await verify(context, work.id);
      expect(failed.passed).toBe(false);
      writeFileSync(marker, "pass\n", "utf8");
      const passed = await verify(context, work.id);
      expect(passed.passed).toBe(true);
      expect(passed.evidence.treeFingerprint).toBe(failed.evidence.treeFingerprint);

      const rejected = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      requireReproFailure(rejected);
      expect(rejected.data.reason).toBe("unchanged-tree");
    });
  });

  test("失敗與通過必須是同一條指令", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 1");
      writeScript(context, "test", "exit 0");
      commitAll(context, "add scripts");

      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);

      const failed = await verify(context, work.id, { script: "verify" });
      expect(failed.passed).toBe(false);
      writeFileSync(join(context.projectPath, "notes.txt"), "修了一些東西\n", "utf8");
      const passed = await verify(context, work.id, { script: "test" });
      expect(passed.passed).toBe(true);
      expect(passed.evidence.treeFingerprint).not.toBe(failed.evidence.treeFingerprint);

      const rejected = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      requireReproFailure(rejected);
      expect(rejected.data.reason).toBe("no-matching-pass");
      expect(
        (rejected.data.failingCommands as string[]).some((command) =>
          command.endsWith("scripts/verify.sh"),
        ),
      ).toBe(true);
    });
  });

  test("逾時的失敗證據不能算重現", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "sleep 2\nexit 0");
      commitAll(context, "add slow script");

      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);

      const timedOut = await verify(context, work.id, { timeoutMs: 100 });
      expect(timedOut.passed).toBe(false);
      expect(timedOut.evidence.exitCode).toBeNull();

      writeScript(context, "verify", "exit 0");
      const passed = await verify(context, work.id);
      expect(passed.passed).toBe(true);

      const rejected = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
      requireReproFailure(rejected);
      expect(rejected.data.reason).toBe("missing-failing-evidence");
    });
  });

  test("結案也套用重現閘門", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);

      const passed = await verify(context, work.id);
      expect(passed.passed).toBe(true);

      const rejected = expectFail(
        await context.call("work_complete", {
          id: work.id,
          expectedVersion: started.version,
          acceptance: [],
        }),
      );
      requireReproFailure(rejected);
      expect(rejected.data.blockedBy).toContain("REPRO_EVIDENCE_REQUIRED");
    });
  });

  test("repro-override ruling 可以放行，但沒有關鍵字的 ruling 不行", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);
      await verify(context, work.id);

      const unrelated = expectFail(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
          evidence: [
            {
              kind: "ruling",
              summary: "文件補充",
              details: { decision: "補一段說明", rationale: "讓審查者看懂" },
            },
          ],
        }),
      );
      requireReproFailure(unrelated);

      const submitted = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
          evidence: [
            {
              kind: "ruling",
              summary: "略過重現步驟",
              details: {
                decision: "repro-override：缺陷來自外部服務，無法在本機重現",
                rationale: "以整合測試與日誌佐證，已在 handoff 記錄",
              },
            },
          ],
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review" });
    });
  });

  test("requireRepro 關閉時不檢查重現鏈", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      const work = await createWork(context, { workType: "feature", requireRepro: false });
      expect(work.requireRepro).toBe(false);
      const started = await claim(context, work);
      await verify(context, work.id);

      const submitted = expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      ).data.work;
      expect(submitted).toMatchObject({ status: "review" });
    });
  });

  test("bugfix 明確關閉 requireRepro 後不需要重現鏈", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 0");
      const work = await createWork(context, {
        workType: "bugfix",
        requireRepro: false,
      });
      expect(work.requireRepro).toBe(false);
      const started = await claim(context, work);
      await verify(context, work.id);

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
    });
  });

  test("通過之後又改動程式碼時，舊的通過證據不能放行送審", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 1");
      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);

      const failed = await verify(context, work.id);
      expect(failed.passed).toBe(false);

      writeScript(context, "verify", "exit 0");
      const passed = await verify(context, work.id);
      expect(passed.passed).toBe(true);

      writeProjectFile(context, "src/app.ts", "export const value = 1;\n");
      requireReproFailure(
        expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: started.version,
            status: "review",
          }),
        ),
      );

      // 在新的工作區指紋上重新通過後才放行。
      const reverified = await verify(context, work.id);
      expect(reverified.passed).toBe(true);
      expect(reverified.evidence.treeFingerprint).not.toBe(passed.evidence.treeFingerprint);

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
    });
  });

  test("通過之後又跑出同一指令的失敗驗證時，舊的通過證據不能放行送審", async () => {
    await withWorkTools(async (context) => {
      writeScript(context, "verify", "exit 1");
      const work = await createWork(context, { workType: "bugfix" });
      const started = await claim(context, work);
      await verify(context, work.id);

      writeScript(context, "verify", "exit 0");
      const passed = await verify(context, work.id);
      expect(passed.passed).toBe(true);

      writeScript(context, "verify", "exit 1");
      const regressed = await verify(context, work.id);
      expect(regressed.passed).toBe(false);

      requireReproFailure(
        expectFail(
          await context.call("work_update", {
            id: work.id,
            expectedVersion: started.version,
            status: "review",
          }),
        ),
      );

      writeScript(context, "verify", "exit 0");
      const fixed = await verify(context, work.id);
      expect(fixed.passed).toBe(true);

      expectOk(
        await context.call("work_update", {
          id: work.id,
          expectedVersion: started.version,
          status: "review",
        }),
      );
    });
  });
});
